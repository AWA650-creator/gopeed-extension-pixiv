/**
 * v2.1.0 本地自测（不依赖 Gopeed，用 Node 直接跑 index.js）
 *   1) 校验 manifest 的 match 规则能命中 作品/用户/收藏/发现/备份 各类链接
 *   2) 用假的 pixiv 接口响应，跑通 单作品 / 收藏夹 / 作者 / 发现 / 备份 / 恢复 / 去重
 *
 * 运行：node test/run-tests.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const source = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' -> ' + detail));
  }
}

/* ---------- 1. 复刻 Gopeed v2.0.0 pkg/util/matcher.go ---------- */
function parsePattern(pattern) {
  let scheme = '';
  let rest = pattern;
  const parts = pattern.split('://');
  if (parts.length === 2) {
    scheme = parts[0];
    rest = parts[1];
  }
  const idx = rest.indexOf('/');
  if (idx < 0) return { scheme, host: rest, path: '/' };
  return { scheme, host: rest.slice(0, idx), path: rest.slice(idx) };
}
function matchHost(pattern, host) {
  if (pattern === '*') return true;
  if (pattern.indexOf('*.') === 0) return host.endsWith(pattern.slice(1));
  return pattern === host;
}
function matchPath(pattern, p) {
  if (pattern === '*') return true;
  if (!pattern.endsWith('*') && !pattern.endsWith('/')) pattern += '/';
  if (!p.endsWith('/')) p += '/';
  if (pattern.indexOf('*') >= 0) {
    return new RegExp('^' + pattern.replace(/\*/g, '.*') + '$').test(p);
  }
  return pattern === p;
}
function gopeedMatch(pattern, urlStr) {
  const u = new URL(urlStr);
  const { scheme, host, path: p } = parsePattern(pattern);
  if (scheme !== '*' && scheme !== u.protocol.replace(':', '')) return false;
  if (!matchHost(host, u.hostname)) return false;
  return matchPath(p, u.pathname);
}
const URLS = manifest.scripts[0].match.urls;
function anyMatch(urlStr) {
  return URLS.some((p) => gopeedMatch(p, u2(urlStr)));
}
function u2(s) {
  return s;
}

console.log('\n[1] manifest 链接匹配');
[
  ['https://www.pixiv.net/artworks/149053843', true],
  ['https://www.pixiv.net/en/artworks/149053843', true],
  ['https://www.pixiv.net/i/149053843', true],
  ['https://www.pixiv.net/member_illust.php?mode=medium&illust_id=149053843', true],
  ['https://www.pixiv.net/users/12345678', true],
  ['https://www.pixiv.net/users/12345678/bookmarks/artworks', true],
  ['https://www.pixiv.net/discovery', true],
  ['https://www.pixiv.net/discovery?mode=all', true],
  ['https://www.pixiv.net/pixiv-dl/backup', true],
  ['https://www.pixiv.net/member.php?id=12345678', true],
  ['https://www.pixiv.net/', false],
  ['https://example.com/users/123', false],
  ['https://www.pixiv.net/novel/show.php?id=1', false],
].forEach(([url, want]) => check(url, anyMatch(url) === want, 'want ' + want));

/* ---------- 2. 跑 index.js ---------- */
function makeStorage(initial) {
  const data = Object.assign({}, initial || {});
  return {
    data,
    async get(k) {
      return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
    },
    async set(k, v) {
      data[k] = v;
    },
    async remove(k) {
      delete data[k];
    },
    async keys() {
      return Object.keys(data);
    },
    async clear() {
      Object.keys(data).forEach((k) => delete data[k]);
    },
  };
}

function runResolve({ url, settings, fetchImpl, storage, onBlob }) {
  return new Promise((resolve) => {
    const logs = [];
    const blobs = [];
    const sandbox = {
      gopeed: {
        settings: Object.assign({}, settings || {}),
        logger: {
          info: (m) => logs.push('INFO ' + m),
          warn: (m) => logs.push('WARN ' + m),
          error: (m) => logs.push('ERROR ' + m),
        },
        storage: storage || makeStorage(),
        events: {
          onResolve: (fn) => {
            sandbox.__handler = fn;
          },
        },
        runtime: {
          blob: {
            async createObjectURL(blob, opts) {
              const text = await blob.text();
              blobs.push({ text, opts });
              if (onBlob) onBlob(text);
              return 'blob:gopeed-test/' + blobs.length;
            },
          },
        },
      },
      fetch: fetchImpl,
      console,
      Blob,
      TextEncoder,
      Date,
    };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    const ctx = { req: { url } };
    sandbox.__handler(ctx)
      .then(() => resolve({ ok: true, ctx, logs, blobs, storage: sandbox.gopeed.storage }))
      .catch((err) => resolve({ ok: false, error: err, logs, blobs, storage: sandbox.gopeed.storage }));
  });
}

function jsonResponse(obj, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(obj)),
  });
}
function textResponse(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
  });
}
function pagesFor(id, n, ext = 'png') {
  const arr = [];
  for (let i = 0; i < n; i++) {
    arr.push({ urls: { original: `https://i.pximg.net/img-original/img/2026/01/01/00/00/00/${id}_p${i}.${ext}` } });
  }
  return { error: false, body: arr };
}
function metaFor(id, title) {
  return { error: false, body: { illustTitle: title, illustType: 0 } };
}

/** 一个按 URL 关键字分发的假 fetch */
function router(rules, fallback) {
  return function (target, opts) {
    for (const [needle, resp] of rules) {
      if (target.indexOf(needle) >= 0) return typeof resp === 'function' ? resp(target, opts) : resp;
    }
    if (fallback) return typeof fallback === 'function' ? fallback(target, opts) : fallback;
    return textResponse('<html>404</html>', 404);
  };
}

(async () => {
  console.log('\n[2] 单个作品：文件夹按 标题_ID 命名');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: router([
        ['/pages', jsonResponse(pagesFor('149053843', 2))],
        ['/ajax/illust/149053843', jsonResponse(metaFor('149053843', '测试/标题:第一话'))],
      ]),
    });
    check('解析成功', r.ok, r.error && r.error.message);
    check('文件夹名 = 标题_ID', r.ok && r.ctx.res.name === '测试_标题_第一话_149053843', r.ok && r.ctx.res.name);
    check('内部文件名与 v2.0.0 一致', r.ok && r.ctx.res.files[0].name === '149053843_p1_测试_标题_第一话.png', r.ok && r.ctx.res.files[0].name);
    check('图片带 referer、不带 cookie', r.ok && r.ctx.res.files[0].req.extra.header.referer === 'https://www.pixiv.net/' && !('cookie' in r.ctx.res.files[0].req.extra.header));
    check('下载后写入去重库', r.ok && JSON.parse(await r.storage.get('seen'))['149053843'].b === 'direct');
  }

  console.log('\n[3] 去重：同作品第二次直接跳过');
  {
    const storage = makeStorage({ seen: JSON.stringify({ 149053843: { b: 'direct', t: '2026-12-01' } }) });
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: router([['/pages', jsonResponse(pagesFor('149053843', 1))]]),
      storage,
    });
    check('抛「已下载过」', !r.ok && /已经下载过/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
  }

  console.log('\n[4] 去重关闭 + 强制重下 ID');
  {
    const storage = makeStorage({ seen: JSON.stringify({ 149053843: { b: 'direct' } }) });
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: { forceIds: '149053843, 222' },
      fetchImpl: router([['/pages', jsonResponse(pagesFor('149053843', 1))], ['/ajax/illust/149053843', jsonResponse(metaFor('149053843', 'x'))]]),
      storage,
    });
    check('强制重下可以继续解析', r.ok, r.error && r.error.message);
  }

  console.log('\n[5] 收藏夹批量');
  {
    const works = [
      { illustId: '1111', illustTitle: '作品A' },
      { illustId: '2222', illustTitle: '作品B' },
      { illustId: '3333', illustTitle: '作品C' },
    ];
    const r = await runResolve({
      url: 'https://www.pixiv.net/users/123/bookmarks/artworks',
      settings: { batchLimit: 2 },
      fetchImpl: router([
        ['/illusts/bookmarks', jsonResponse({ error: false, body: { works, total: 3 } })],
        ['/ajax/user/123?', jsonResponse({ error: false, body: { name: '测试用户' } })],
        ['/pages', (target) => jsonResponse(pagesFor((target.match(/(\d+)_p/) || [])[1] || '0', 1))],
      ]),
      // 每个作品的 meta 走 fallback：直接按 id 生成
    });
    check('解析成功', r.ok, r.error && r.error.message);
    check('文件夹 = 用户名+的收藏夹', r.ok && r.ctx.res.name === '测试用户_的收藏夹' || (r.ok && r.ctx.res.name === '测试用户的收藏夹'), r.ok && r.ctx.res.name);
    check('只处理 batchLimit 个作品', r.ok && r.ctx.res.files.length === 2, r.ok && r.ctx.res.files.length);
    const seenAfter = JSON.parse(await r.storage.get('seen'));
    check('去重库记录了 2 个收藏作品', Object.keys(seenAfter).length === 2 && seenAfter['1111'].b === 'bookmark', JSON.stringify(seenAfter));
    check('保存了收藏翻页游标', (await r.storage.get('cursor:bm:123')) !== null);
  }

  console.log('\n[6] 作者全部作品');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/users/999',
      settings: { batchLimit: 2 },
      fetchImpl: router([
        ['/profile/all', jsonResponse({ error: false, body: { illusts: { '2026-12': ['9001', '9002'], '2026-11': ['9003'] } } })],
        ['/ajax/user/999?', jsonResponse({ error: false, body: { name: '作者君' } })],
        ['/pages', (target) => jsonResponse(pagesFor('x', 1))],
        ['/ajax/illust/', (target) => jsonResponse(metaFor('x', 'T'))],
      ]),
    });
    check('解析成功', r.ok, r.error && r.error.message);
    check('文件夹 = 用户名+的作品', r.ok && r.ctx.res.name === '作者君的作品', r.ok && r.ctx.res.name);
    check('一次只处理 2 个', r.ok && r.ctx.res.files.length === 2, r.ok && r.ctx.res.files.length);
    check('进度游标 = 2', (await r.storage.get('cursor:au:999')) === '2', await r.storage.get('cursor:au:999'));
  }

  console.log('\n[7] 发现');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryLimit: 5 },
      fetchImpl: router([
        [
          '/ajax/discovery/artworks',
          jsonResponse({
            error: false,
            body: {
              recommendedIllusts: [{ illustId: '7771' }, { illustId: '7772' }],
              thumbnails: { illust: { 7771: { illustTitle: '发现A' } } },
            },
          }),
        ],
        ['/pages', (target) => jsonResponse(pagesFor('x', 1))],
        ['/ajax/illust/', (target) => jsonResponse(metaFor('x', 'T'))],
      ]),
    });
    check('解析成功', r.ok, r.error && r.error.message);
    check('文件夹以 发现_ 开头', r.ok && /^发现_/.test(r.ctx.res.name), r.ok && r.ctx.res.name);
    check('两个作品都进文件列表', r.ok && r.ctx.res.files.length === 2, r.ok && r.ctx.res.files.length);
    const seenAfter = JSON.parse(await r.storage.get('seen'));
    check('发现记录 bucket = discovery', seenAfter['7771'].b === 'discovery');
  }

  console.log('\n[8] 发现：全都下过了要报清楚');
  {
    const storage = makeStorage({ seen: JSON.stringify({ 7771: { b: 'discovery' }, 7772: { b: 'discovery' } }) });
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: {},
      fetchImpl: router([
        ['/ajax/discovery/artworks', jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '7771' }, { illustId: '7772' }] } })],
      ]),
      storage,
    });
    check('提示这批都下过', !r.ok && /都已经下载过/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
  }

  console.log('\n[9] 发现条数上限被压到 30');
  {
    let requested = '';
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryLimit: 999, batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery/artworks') >= 0) {
          requested = target;
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '8881' }] } });
        }
        if (target.indexOf('/pages') >= 0) return jsonResponse(pagesFor('x', 1));
        return jsonResponse(metaFor('x', 'T'));
      },
    });
    check('limit 被压到 30', requested.indexOf('limit=30') >= 0, requested);
    check('解析成功', r.ok, r.error && r.error.message);
  }

  console.log('\n[10] 备份');
  {
    const storage = makeStorage({
      seen: JSON.stringify({
        1111: { b: 'bookmark', t: '2026-12-01' },
        2222: { b: 'discovery', t: '2026-12-02' },
        3333: { b: 'direct', t: '2026-12-03' },
      }),
    });
    const r = await runResolve({
      url: 'https://www.pixiv.net/pixiv-dl/backup',
      settings: { cookie: 'PHPSESSID=secret', backupDirs: '发现' },
      fetchImpl: () => textResponse('nope', 404),
      storage,
    });
    check('备份成功', r.ok, r.error && r.error.message);
    check('只生成一个文件、没有文件夹', r.ok && r.ctx.res.name === '' && r.ctx.res.files.length === 1, r.ok && JSON.stringify(r.ctx.res.name));
    check('文件名是 .json', r.ok && /\.json$/.test(r.ctx.res.files[0].name), r.ok && r.ctx.res.files[0].name);
    const payload = JSON.parse(r.blobs[0].text);
    check('只含「发现」目录的记录', Object.keys(payload.seen).length === 1 && payload.seen['2222'], JSON.stringify(Object.keys(payload.seen)));
    check('Cookie 被打码', /已隐藏/.test(payload.settings.cookie), payload.settings.cookie);
  }

  console.log('\n[11] 恢复：粘贴备份 JSON 自动识别');
  {
    const storage = makeStorage();
    const backup = JSON.stringify({ format: 'gopeed-pixiv-backup', seen: { 5555: { b: 'bookmark' }, 6666: { b: 'direct' } } });
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: { restoreData: backup },
      fetchImpl: router([['/pages', jsonResponse(pagesFor('149053843', 1))], ['/ajax/illust/149053843', jsonResponse(metaFor('149053843', 't'))]]),
      storage,
    });
    check('解析照常成功', r.ok, r.error && r.error.message);
    const seen = JSON.parse(await storage.get('seen'));
    check('备份里的 ID 全部导入', !!seen['5555'] && !!seen['6666'] && !!seen['149053843'], JSON.stringify(Object.keys(seen)));
    check('记录了恢复签名，不会反复导入', (await storage.get('restoreSig')) !== null);
  }

  console.log('\n[12] 恢复：粘贴纯 ID 列表');
  {
    const storage = makeStorage();
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: { restoreData: '123456, 234567 345678' },
      fetchImpl: router([['/pages', jsonResponse(pagesFor('149053843', 1))], ['/ajax/illust/149053843', jsonResponse(metaFor('149053843', 't'))]]),
      storage,
    });
    const seen = JSON.parse(await storage.get('seen'));
    check('三个 ID 都导入', !!seen['123456'] && !!seen['234567'] && !!seen['345678'], JSON.stringify(Object.keys(seen)));
    check('解析成功', r.ok, r.error && r.error.message);
  }

  console.log('\n[13] 设置里手工加「已下载 ID」');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: { dedupIds: '149053843' },
      fetchImpl: router([['/pages', jsonResponse(pagesFor('149053843', 1))]]),
    });
    check('手工列入的 ID 也会跳过', !r.ok && /已经下载过/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
  }

  console.log('\n[14] 收藏夹 batchLimit=1：文件夹变成 标题_ID（可以拼出三层目录）');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/users/123/bookmarks/artworks',
      settings: { batchLimit: 1 },
      fetchImpl: router([
        ['/illusts/bookmarks', jsonResponse({ error: false, body: { works: [{ illustId: '1111', illustTitle: '作品A' }], total: 5 } })],
        ['/ajax/user/123?', jsonResponse({ error: false, body: { name: '测试用户' } })],
        ['/pages', jsonResponse(pagesFor('1111', 3))],
        ['/ajax/illust/', jsonResponse(metaFor('x', 'T'))],
      ]),
    });
    check('文件夹 = 标题_ID', r.ok && r.ctx.res.name === '作品A_1111', r.ok && r.ctx.res.name);
    check('文件是 3 张', r.ok && r.ctx.res.files.length === 3, r.ok && r.ctx.res.files.length);
  }

  console.log('\n[15] 分级带空格 "r18 "：仍然按 r18 请求（修 2.1.0 的静默降级）');
  {
    let requested = '';
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'r18 ', batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0) {
          requested = target;
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '9001' }], thumbnails: { illust: {} } } });
        }
        return jsonResponse(pagesFor('x', 1));
      },
    });
    check('请求里是 mode=r18', requested.indexOf('mode=r18') >= 0, requested);
    check('解析成功', r.ok, r.error && r.error.message);
  }

  console.log('\n[16] r18 空列表 → 自动回退 all 再试');
  {
    let calls = [];
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'r18', batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0) {
          calls.push(target.indexOf('mode=r18') >= 0 ? 'r18' : 'all');
          if (target.indexOf('mode=r18') >= 0) return jsonResponse({ error: false, body: { recommendedIllusts: [], thumbnails: {} } });
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '9100' }], thumbnails: { illust: {} } } });
        }
        return jsonResponse(pagesFor('x', 1));
      },
    });
    check('先 r18 再 all', calls.join('>') === 'r18>all', calls.join('>'));
    check('回退后解析成功', r.ok, r.error && r.error.message);
    check('日志说明了回退', r.logs.some((l) => l.indexOf('已回退 all') >= 0), r.logs.slice(-3).join(' | '));
  }

  console.log('\n[17] r18 空 + all 也空：报错要指向浏览限制');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'r18' },
      fetchImpl: (target) =>
        target.indexOf('/ajax/discovery') >= 0
          ? jsonResponse({ error: false, body: { recommendedIllusts: [], thumbnails: {} } })
          : jsonResponse(pagesFor('x', 1)),
    });
    check('抛错', !r.ok);
    check('提到浏览限制', !r.ok && /浏览限制/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
    check('不再甩锅给 Cookie', !r.ok && !/需要 Cookie/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
  }

  console.log('\n[18] 发现汇总日志');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'all', discoveryLimit: 12, batchLimit: 2 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0)
          return jsonResponse({
            error: false,
            body: { recommendedIllusts: [{ illustId: '9201' }, { illustId: '9202' }, { illustId: '9203' }], thumbnails: { illust: {} } },
          });
        if (target.indexOf('/ajax/illust/9202') >= 0)
          return Promise.resolve({ ok: false, status: 403, text: () => Promise.resolve('forbidden') });
        return jsonResponse(pagesFor('x', 1));
      },
    });
    const line = r.logs.find((l) => l.indexOf('发现汇总') >= 0) || '';
    check('有汇总行', !!line, r.logs.join(' | ').slice(0, 200));
    check('汇总里写明要 12 个', line.indexOf('要 12 个') >= 0, line);
    check('汇总里统计到 1 个失败', line.indexOf('失败 1') >= 0, line);
    check('失败原因分类是 HTTP 403', line.indexOf('HTTP 403') >= 0, line);
    check('403 那个不占名额，自动补到第 3 个，成功 2 个', r.ok && r.ctx.res.files.length === 2, r.ok && r.ctx.res.files.length);
  }

  console.log('\n[19] 只给 thumbnails、没有 recommendedIllusts 也能认出来');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0)
          return jsonResponse({ error: false, body: { recommendedIllusts: [], thumbnails: { illust: { 9301: { illustTitle: '只有缩略图' } } } } });
        return jsonResponse(pagesFor('x', 1));
      },
    });
    check('认出 1 个作品', r.ok && r.ctx.res.files.length === 1, r.ok ? 'ok' : r.error.message);
    check('ID 是 9301', r.ok && r.ctx.res.files[0].name.indexOf('9301') === 0, r.ok && r.ctx.res.files[0].name);
  }

  console.log('\n[20] 收藏夹也有失败汇总');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/users/123/bookmarks/artworks',
      settings: { batchLimit: 2 },
      fetchImpl: (target) => {
        if (target.indexOf('/illusts/bookmarks') >= 0)
          return jsonResponse({ error: false, body: { works: [{ illustId: '1111' }, { illustId: '2222' }], total: 2 } });
        if (target.indexOf('/ajax/user/123?') >= 0) return jsonResponse({ error: false, body: { name: 'U' } });
        if (target.indexOf('1111') >= 0) return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('nf') });
        return jsonResponse(pagesFor('x', 1));
      },
    });
    const line = r.logs.find((l) => l.indexOf('收藏夹汇总') >= 0) || '';
    check('有汇总行', !!line, line);
    check('失败原因 HTTP 404', line.indexOf('HTTP 404') >= 0, line);
    check('404 那个被跳过并自动补上，成功 2 个', r.ok && r.ctx.res.files.length === 2, r.ok && r.ctx.res.files.length);
  }

  console.log('\n[21] batchLimit=1 + 第一个作品 404：不拖垮整个任务，自动往后补');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'r18', batchLimit: 1, discoveryLimit: 20 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0)
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '7311' }, { illustId: '7312' }], thumbnails: { illust: {} } } });
        if (target.indexOf('/ajax/illust/7311/pages') >= 0) return textResponse('{"error":true,"message":"","body":[]}', 404);
        return jsonResponse(pagesFor('7312', 1));
      },
    });
    check('任务没失败', r.ok, r.error && r.error.message);
    check('拿到第 2 个作品的文件', r.ok && r.ctx.res.files.length === 1, r.ok && r.ctx.res.files.length);
    check('日志说被跳过了', r.logs.some((l) => l.indexOf('被跳过') >= 0), r.logs.slice(-4).join(' | '));
  }

  console.log('\n[22] 试的那些全坏：报错写清原因和个数');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { discoveryMode: 'all', batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0)
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '7411' }, { illustId: '7412' }, { illustId: '7413' }], thumbnails: { illust: {} } } });
        return textResponse('{"error":true,"message":"","body":[]}', 404);
      },
    });
    check('抛错', !r.ok, 'ok?');
    check('错误带原因分类', !r.ok && /HTTP 404/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
    check('错误带尝试个数', !r.ok && /3 个作品/.test(r.error.message), r.ok ? 'ok?' : r.error.message);
  }

  console.log('\n[23] 5xx 抽风会重试一次');
  {
    let pagesCalls = 0;
    const r = await runResolve({
      url: 'https://www.pixiv.net/discovery',
      settings: { batchLimit: 1 },
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/discovery') >= 0)
          return jsonResponse({ error: false, body: { recommendedIllusts: [{ illustId: '7511' }], thumbnails: { illust: {} } } });
        if (target.indexOf('/ajax/illust/7511/pages') >= 0) {
          pagesCalls++;
          if (pagesCalls === 1) return textResponse('upstream busy', 503);
          return jsonResponse(pagesFor('7511', 1));
        }
        return jsonResponse({ error: false, body: { illustId: '7511', illustTitle: 'T', userId: '1', pageCount: 1 } });
      },
    });
    check('pages 请求了两次', pagesCalls === 2, pagesCalls);
    check('重试后成功', r.ok, r.error && r.error.message);
    check('日志里有「再试一次」', r.logs.some((l) => l.indexOf('再试一次') >= 0), r.logs.join(' | ').slice(0, 200));
  }

  console.log('\n[24] 404 不浪费时间去重试');
  {
    let pagesCalls = 0;
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/7611',
      settings: {},
      fetchImpl: (target) => {
        if (target.indexOf('/ajax/illust/7611/pages') >= 0) {
          pagesCalls++;
          return textResponse('{"error":true,"message":"","body":[]}', 404);
        }
        return jsonResponse({ error: false, body: {} });
      },
    });
    check('只请求一次', pagesCalls === 1, pagesCalls);
    check('单作品 404 会失败', !r.ok, 'ok?');
  }

  console.log('\n[25] pixiv-dl/stats：把内部去重库导出来看');
  {
    const storage = makeStorage({
      seen: JSON.stringify({ 149053843: { b: 'direct', t: '2026-12-23' }, 143740189: { b: 'discovery', t: '2026-12-23' } }),
    });
    const r = await runResolve({ url: 'https://www.pixiv.net/pixiv-dl/stats', settings: {}, storage });
    check('成功', r.ok, r.error && r.error.message);
    check('产出 json 文件', r.ok && /\.json$/.test(r.ctx.res.files[0].name), r.ok && r.ctx.res.files[0].name);
    const body = r.blobs.length ? JSON.parse(r.blobs[0].text) : null;
    check('total = 2', body && body.total === 2, body && body.total);
    check('按来源分类', body && body.byBucket.discovery === 1 && body.byBucket.direct === 1, body && JSON.stringify(body.byBucket));
    check('日志写了条数', r.logs.some((l) => l.indexOf('去重库共 2 条') >= 0), r.logs.join(' | ').slice(0, 200));
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败\n');
  process.exit(fail ? 1 : 0);
})();
