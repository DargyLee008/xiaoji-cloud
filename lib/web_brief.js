'use strict';

// 小玑 · 联网速查（互动与探索板块）
// 输入一个主题（留空则她自己轮转挑一个），检索 → 抓取原文页 → 模型整理成简报（要点 + 来源 + 待核实）。
// 复用 web_researcher 的安全抓取 / 来源分级 / 搜索；只写 kb/research/reports/，不碰 kb.sqlite。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const wr = require('./web_researcher');

const clean = (value, max = 500) =>
  String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);

const sha1 = (value) => crypto.createHash('sha1').update(String(value), 'utf8').digest('hex');

const localDay = (date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);

const localTime = (date) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date).replace(/\//g, '-');

// 留空主题时按序轮转，保证每次「自主」挑的题不同、且都在审图/规范知识域内
const AUTO_TOPICS = [
  '建筑防火通用规范 GB 55037-2022 现行实施要求',
  '既有建筑改造 消防设计审查验收 最新政策',
  '屋面防水工程 最新规范 设计工作年限',
  '建筑节能与可再生能源利用通用规范 现行要求',
  '民用建筑通用规范 GB 55031-2022 主要变化',
  '建筑与市政工程无障碍通用规范 现行要求',
  '建筑电气与智能化通用规范 GB 55024-2022 修订内容',
  '建筑防火通用规范 与 GB 50016 同时适用 效力边界'
];

const TIER_LABEL = { official: '官方', institution: '机构', professional: '专业', lead: '其他', blocked: '屏蔽' };

const SEARCH_HOSTS = ['so.com', 'baidu.com', 'sogou.com', 'bing.com', 'google.com', '360.cn'];
const STOP_WORDS = new Set(['现行', '要求', '最新', '规范', '标准', '规定', '修订', '内容', '主要', '变化', '实施', '废止', '替代', '政策', '工程', '设计', '建筑']);

// 从主题里抽检索关键词：标准编号取数字段，中文按整词 + 2 字切片；用来把明显不相关的搜索结果挡掉
function topicTokens(topic) {
  const s = String(topic || '');
  const out = [];
  for (const m of s.matchAll(/\b(?:GB|JGJ|CJJ|DB\d*|T)\s*\d{3,5}(?:[-—]\d{2,4})?/gi)) {
    const digits = m[0].replace(/[^0-9]/g, '');
    if (digits.length >= 4) out.push(digits);
  }
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const word = m[0];
    out.push(word);
    if (word.length > 4) for (let i = 0; i + 2 <= word.length; i += 2) out.push(word.slice(i, i + 2));
  }
  return Array.from(new Set(out.map((x) => x.toLowerCase()).filter((x) => x && !STOP_WORDS.has(x))));
}

function filterRelevant(results, topic) {
  const list = Array.isArray(results) ? results : [];
  const tokens = topicTokens(topic);
  if (!tokens.length) return list;
  const hit = list.filter((r) => {
    const hay = ((r && r.title) || '') + ' ' + ((r && r.url) || '');
    return tokens.some((t) => hay.toLowerCase().includes(t));
  });
  return hit.length ? hit : list;
}

// 同一篇文章的电脑版/手机版去重
function canonicalUrlKey(url) {
  return String(url || '').replace(/^https?:\/\//i, '').replace(/^m\./i, '').replace(/\/mpost_/i, '/post_').replace(/[?#].*$/, '').replace(/\/$/, '');
}

function createWebBrief(deps = {}) {
  const root = deps.root;
  if (!root) throw new Error('web brief requires root');
  const chat = deps.chatOnce;
  if (typeof chat !== 'function') throw new Error('web brief requires chatOnce');
  const projectRoot = path.resolve(root, '..');
  // 默认留档在本地 kb/research/reports；云端值守传 reportsDir 时写到 kb/cloud/research/reports，互不覆盖
  const reportsDir = deps.reportsDir ? path.resolve(deps.reportsDir) : path.join(projectRoot, 'kb', 'research', 'reports');
  const indexPath = path.join(reportsDir, 'index.json');
  const searchWeb = deps.searchWeb || wr.search360;
  const fallbackSearch = deps.searchFallback !== undefined
    ? deps.searchFallback
    : (searchWeb !== wr.search360 ? wr.search360 : wr.searchBaidu);
  const fetchSource = deps.fetchSource || wr.fetchWithSafeRedirects;
  const sourcePolicy = deps.sourcePolicy || wr.DEFAULT_SOURCE_POLICY;
  const nowFn = deps.now || (() => new Date());
  const selfLog = typeof deps.selfLog === 'function' ? deps.selfLog : () => {};
  let busy = false;

  function loadIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (Array.isArray(raw.items)) return raw;
    } catch {}
    return { version: 1, updated: null, items: [] };
  }

  function saveIndex(index) {
    fs.mkdirSync(reportsDir, { recursive: true });
    index.updated = nowFn().toISOString();
    const tmp = indexPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8');
    fs.renameSync(tmp, indexPath);
  }

  function autoTopic(count) {
    if (Array.isArray(deps.topics) && deps.topics.length) return deps.topics[count % deps.topics.length];
    return AUTO_TOPICS[count % AUTO_TOPICS.length];
  }

  async function searchBoth(topic, limit = 10) {
    let results = [];
    try {
      results = await searchWeb(topic, { limit });
    } catch (error) {
      selfLog('联网速查搜索失败：' + error.message);
    }
    if ((!results || !results.length) && fallbackSearch) {
      try {
        const alt = await fallbackSearch(topic, { limit });
        if (Array.isArray(alt) && alt.length) results = alt;
      } catch (error) {
        selfLog('联网速查备用搜索失败：' + error.message);
      }
    }
    return Array.isArray(results) ? results : [];
  }

  async function gatherSources(topic, n) {
    const raw = await searchBoth(topic, 10);
    const relevant = filterRelevant(raw, topic);
    const ranked = wr.rankResults(relevant, sourcePolicy).filter((item) => item.tier !== 'blocked');
    const picked = ranked.slice(0, Math.min(6, Math.max(n + 2, 4)));
    const settled = await Promise.allSettled(picked.map(async (item) => {
      const page = await fetchSource(item.url, { timeout: 12000 });
      const finalUrl = wr.safeHttpUrl(page.url || item.url);
      if (!finalUrl) throw new Error('unsafe final url');
      const source = wr.classifySource(finalUrl, sourcePolicy);
      if (source.tier === 'blocked' || SEARCH_HOSTS.some((h) => source.host === h || source.host.endsWith('.' + h))) {
        throw new Error('blocked or search-engine page');
      }
      const text = clean(page.text, 90000);
      if (text.length < 200) throw new Error('page too short');
      return {
        title: clean(item.title || text.slice(0, 60), 160),
        url: finalUrl,
        host: source.host,
        tier: source.tier,
        text: text.slice(0, 9000)
      };
    }));
    const sources = [];
    const seenUrl = new Set();
    const seenTitle = new Set();
    for (const row of settled) {
      if (row.status !== 'fulfilled' || !row.value) continue;
      const key = canonicalUrlKey(row.value.url);
      const titleKey = clean(row.value.title, 160).replace(/\s+/g, '');
      if (seenUrl.has(key) || (titleKey && seenTitle.has(titleKey))) continue;
      seenUrl.add(key);
      if (titleKey) seenTitle.add(titleKey);
      sources.push(row.value);
    }
    return sources.slice(0, n);
  }

  function buildPrompt(topic, sources) {
    const evidence = sources.map((source, index) => [
      '【来源 ' + (index + 1) + '】',
      '标题：' + source.title,
      'URL：' + source.url,
      '等级：' + (TIER_LABEL[source.tier] || source.tier),
      '正文：',
      source.text.slice(0, 3200)
    ].join('\n')).join('\n\n');
    return [
      '你是小玑的联网速查编辑。根据下面抓取到的网页原文，围绕主题整理一份**给主人看的简要报告**。',
      '',
      '规则：',
      '1. 只使用下面来源的原文，不补外部记忆；数字、标准号、日期、条号原文没写就不要写。',
      '2. 每个要点必须标出来源编号（source 字段，数组，如 [1] 或 [1,3]）；尽量附一句原文逐字 quote（≤80字）。',
      '3. 来源之间有矛盾或只有单一来源时，写进 caveats；原文没交代的也写进去。',
      '4. 要点 3~5 条，每条 ≤80 字，讲人话，别堆术语。',
      '5. 输出单个合法 JSON，不要 Markdown，字符串里不要换行。',
      '',
      '主题：' + topic,
      '',
      evidence,
      '',
      '只输出 JSON：',
      '{"title":"简报标题（≤20字）","summary":"一句话结论（≤80字）","points":[{"text":"要点","cite":[1],"quote":"原文逐字片段（可选）"}],"caveats":["分歧或待核实"]}'
    ].join('\n');
  }

  function normalizeBrief(raw, topic, sources) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const maxIdx = sources.length;
    const points = [];
    const rawPoints = Array.isArray(r.points) ? r.points : (Array.isArray(r.findings) ? r.findings : []);
    for (const item of rawPoints) {
      const obj = typeof item === 'string' ? { text: item } : (item || {});
      const text = clean(obj.text || obj.point || obj.claim, 160);
      if (!text) continue;
      let cite = Array.isArray(obj.cite) ? obj.cite : (Array.isArray(obj.sources) ? obj.sources : []);
      cite = cite.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 1 && x <= maxIdx);
      if (!cite.length) cite = [1];
      const quote = clean(obj.quote, 120);
      points.push({ text, cite: Array.from(new Set(cite)).slice(0, 3), quote: quote || '' });
      if (points.length >= 6) break;
    }
    const summary = clean(r.summary, 180);
    if (points.length < 2 && !summary) return null;
    if (points.length < 2 && summary) points.push({ text: summary, cite: [1], quote: '' });
    const caveats = (Array.isArray(r.caveats) ? r.caveats : []).map((c) => clean(c, 160)).filter(Boolean).slice(0, 4);
    return {
      title: clean(r.title, 60) || ('联网速查：' + topic),
      summary: summary || points[0].text,
      points,
      caveats
    };
  }

  function fallbackBrief(topic, sources) {
    return {
      title: '联网速查：' + topic,
      summary: '已抓取 ' + sources.length + ' 篇网页；模型整理这次不可用，先列出抓到的来源要点，未做归纳。',
      points: sources.slice(0, 4).map((s, i) => ({
        text: s.title,
        cite: [i + 1],
        quote: s.text.slice(0, 60)
      })),
      caveats: ['模型提炼不可用，本简报仅为来源标题与摘录，未经归纳，请点开原文核对']
    };
  }

  async function distill(topic, sources) {
    try {
      const raw = await chat([
        { role: 'system', content: '你是小玑的联网速查编辑。只依据给定网页原文，输出合法 JSON，不编造数字和条号。' },
        { role: 'user', content: buildPrompt(topic, sources) }
      ], 1500, 0.2);
      const parsed = normJson(raw);
      const brief = normalizeBrief(parsed, topic, sources);
      if (brief) return brief;
      const keys = parsed && typeof parsed === 'object' ? Object.keys(parsed).join(',') : 'null';
      selfLog('联网速查：模型返回结构不完整（keys=' + keys.slice(0, 80) + '），改用来源降级简报');
    } catch (error) {
      selfLog('联网速查：模型整理失败，改用来源降级简报：' + error.message);
    }
    return fallbackBrief(topic, sources);
  }

  function normJson(raw) {
    try { return wr.extractJson(raw); } catch { return null; }
  }

  function renderMarkdown(report) {
    const sources = report.sources || [];
    const official = sources.filter((s) => s.tier === 'official').length;
    const lines = [
      '# 联网速查 · ' + report.topic,
      '',
      '> ' + localTime(new Date(report.at)) + ' · 小玑自动检索整理 · 来源 ' + sources.length + ' 篇（官方 ' + official + ' 篇）' + (report.auto_topic ? ' · 主题由她自选' : ''),
      '',
      '**一句话结论**：' + report.summary,
      '',
      '## 要点',
      ''
    ];
    report.points.forEach((p, i) => {
      lines.push((i + 1) + '. ' + p.text + ' 〔来源 ' + p.cite.join('、') + '〕');
      if (p.quote) lines.push('   > 原文：“' + p.quote + '”');
    });
    lines.push('', '## 分歧与待核实', '');
    if (report.caveats.length) report.caveats.forEach((c) => lines.push('- ' + c));
    else lines.push('- 来源之间未发现明显分歧；引用前请点开原文核对');
    lines.push('', '## 来源', '');
    sources.forEach((s, i) => {
      lines.push('[' + (i + 1) + '] ' + s.title + ' — ' + s.host + '（' + (TIER_LABEL[s.tier] || s.tier) + '）<' + s.url + '>');
    });
    lines.push('', '> 本简报由小玑联网检索后自动整理，只作线索与速览，不替代规范原文与审查结论；可回跳来源见上。', '');
    return lines.join('\n');
  }

  async function run(options = {}) {
    if (busy) return { ok: false, error: '正在联网查询中，请稍候再试' };
    busy = true;
    const started = Date.now();
    const at = nowFn();
    const index = loadIndex();
    const asked = clean(options.q != null ? options.q : options.topic, 160);
    const auto = !asked;
    const topic = asked || autoTopic(index.items.length);
    const n = Math.max(2, Math.min(6, Number(options.n) || 4));
    try {
      const sources = await gatherSources(topic, n);
      if (!sources.length) {
        return { ok: false, error: '没有搜到或没抓到可读网页（网络/搜索可能不可用），这次没写报告。' };
      }
      const brief = await distill(topic, sources);
      const report = {
        ok: true,
        id: 'R-' + sha1(topic + at.toISOString()).slice(0, 10),
        at: at.toISOString(),
        topic,
        auto_topic: auto,
        title: brief.title,
        summary: brief.summary,
        points: brief.points,
        caveats: brief.caveats,
        sources: sources.map((s, i) => ({ index: i + 1, title: s.title, url: s.url, host: s.host, tier: s.tier })),
        source_count: sources.length,
        official_count: sources.filter((s) => s.tier === 'official').length,
        elapsed_ms: Date.now() - started
      };
      report.markdown = renderMarkdown(report);
      const day = localDay(at);
      const dir = path.join(reportsDir, day);
      fs.mkdirSync(dir, { recursive: true });
      const slug = topic.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'brief';
      const file = path.join(dir, slug + '-' + sha1(report.id).slice(0, 6) + '.md');
      fs.writeFileSync(file, report.markdown, 'utf8');
      report.file = path.relative(projectRoot, file).replace(/\\/g, '/');
      index.items.push({
        id: report.id, at: report.at, topic: report.topic, auto_topic: auto,
        title: report.title, summary: report.summary, file: report.file,
        source_count: report.source_count, official_count: report.official_count,
        points: report.points.length, elapsed_ms: report.elapsed_ms,
        sources: report.sources.map((s) => ({ title: s.title, url: s.url, host: s.host, tier: s.tier }))
      });
      index.items = index.items.slice(-200);
      saveIndex(index);
      return report;
    } catch (error) {
      selfLog('联网速查失败：' + error.message);
      return { ok: false, error: '联网速查失败：' + clean(error.message, 160) };
    } finally {
      busy = false;
    }
  }

  function recent(limit = 6) {
    const index = loadIndex();
    const n = Math.max(1, Math.min(20, Number(limit) || 6));
    const items = index.items.slice(-n).reverse().map((item) => {
      const out = { ...item };
      try {
        out.markdown = fs.readFileSync(path.join(projectRoot, item.file), 'utf8').slice(0, 6000);
      } catch { out.markdown = ''; }
      return out;
    });
    return { total: index.items.length, items };
  }

  return { run, recent, reportsDir, indexPath, _internal: { buildPrompt, normalizeBrief, renderMarkdown } };
}

module.exports = createWebBrief;
module.exports.AUTO_TOPICS = AUTO_TOPICS;
