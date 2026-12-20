/**
 * 本地自测：不依赖 Gopeed，用 Node 直接跑 index.js 的解析逻辑。
 *   1) 校验 manifest 里的 match 规则是否真能命中各种 pixiv 链接
 *      （match 算法照抄 Gopeed v2.0.0 pkg/util/matcher.go）
 *   2) 用假的 pixiv 接口响应，检查生成的文件名 / 请求头 / 报错文案
 *
 * 运行：node test/run-tests.js
 */
const fs = require('fs');
const path = require('path');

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
    console.log('  FAIL ' + name + (detail ? ' -> ' + detail : ''));
  }
}

/* ---------- 1. 复刻 Gopeed 的 URL 匹配 ---------- */
function parsePattern(pattern) {
  let scheme = '';
  let rest = pattern;
  const parts = pattern.split('://');
  if (parts.length === 2) {
    scheme = parts[0];
    rest = parts[1];
  }
  let host = rest;
  let p = '/';
  const idx = rest.indexOf('/');
  if (idx >= 0) {
    host = rest.slice(0, idx);
    p = rest.slice(idx);
  }
  return { scheme, host, path: p };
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
    const re = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    return re.test(p);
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
function anyMatch(urlStr) {
  return (manifest.scripts[0].match.urls || []).some((p) => gopeedMatch(p, urlStr));
}

console.log('\n[1] manifest 链接匹配');
[
  ['https://www.pixiv.net/artworks/149053843', true],
  ['https://www.pixiv.net/en/artworks/149053843', true],
  ['https://pixiv.net/artworks/149053843', true],
  ['https://www.pixiv.net/artworks/149053843/', true],
  ['https://www.pixiv.net/artworks/149053843?foo=bar', true],
  ['https://m.pixiv.net/artworks/149053843', true],
  ['https://www.pixiv.net/i/149053843', true],
  ['https://www.pixiv.net/member_illust.php?mode=medium&illust_id=149053843', true],
  ['https://www.pixiv.net/users/12345678', false],
  ['https://www.pixiv.net/', false],
  ['https://example.com/artworks/149053843', false],
].forEach(([url, want]) => check(url, anyMatch(url) === want, 'want ' + want));

/* ---------- 2. 跑 index.js 的解析逻辑 ---------- */
function runResolve({ url, settings, fetchImpl }) {
  return new Promise((resolve) => {
    const logs = [];
    const sandbox = {
      gopeed: {
        settings: settings || {},
        logger: {
          info: (m) => logs.push('INFO ' + m),
          warn: (m) => logs.push('WARN ' + m),
          error: (m) => logs.push('ERROR ' + m),
        },
        events: {
          onResolve: (fn) => {
            sandbox.__handler = fn;
          },
        },
      },
      fetch: fetchImpl,
      console,
    };
    const vm = require('vm');
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    const ctx = { req: { url } };
    sandbox.__handler(ctx)
      .then(() => resolve({ ok: true, ctx, logs }))
      .catch((err) => resolve({ ok: false, error: err, logs }));
    void resolve;
  });
}

function jsonResponse(obj, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(obj)),
  });
}
function textResponse(body, status) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
  });
}

const PAGES = {
  error: false,
  body: [
    { urls: { original: 'https://i.pximg.net/img-original/img/2026/01/01/00/00/00/149053843_p0.png' } },
    { urls: { original: 'https://i.pximg.net/img-original/img/2026/01/01/00/00/00/149053843_p1.jpg' } },
  ],
};
const META = { error: false, body: { illustTitle: '测试/标题:第一话', illustType: 0 } };

(async () => {
  console.log('\n[2] 正常多图作品');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: (target) => {
        if (target.indexOf('/pages') >= 0) return jsonResponse(PAGES);
        return jsonResponse(META);
      },
    });
    check('解析成功', r.ok, r.error && r.error.message);
    const files = r.ok ? r.ctx.res.files : [];
    check('文件名去掉了非法字符', files[0] && files[0].name === '149053843_p1_测试_标题_第一话.png', files[0] && files[0].name);
    check('第二页扩展名跟着原图走', files[1] && files[1].name.endsWith('.jpg'), files[1] && files[1].name);
    check('任务组名', r.ok && r.ctx.res.name === 'pixiv_149053843');
    check('图片请求带 referer', files[0] && files[0].req.extra.header.referer === 'https://www.pixiv.net/');
    check('图片请求不带 cookie', files[0] && !('cookie' in files[0].req.extra.header));
    check('有日志输出', r.logs.length > 0, r.logs.join(' | '));
  }

  console.log('\n[3] 单图作品');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/i/149053843',
      settings: { withTitle: false },
      fetchImpl: (target) => (target.indexOf('/pages') >= 0 ? jsonResponse({ error: false, body: [PAGES.body[0]] }) : jsonResponse(META)),
    });
    check('关掉标题后不请求 meta 接口', r.ok && r.logs.every((l) => l.indexOf('meta') < 0));
    check('单图不带 _p 后缀', r.ok && r.ctx.res.files[0].name === '149053843.png', r.ok && r.ctx.res.files[0].name);
  }

  console.log('\n[4] 403（需要 Cookie）');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: () => textResponse('<html>403</html>', 403),
    });
    check('抛错', !r.ok);
    check('提示填 Cookie', !r.ok && /Cookie/.test(r.error.message), r.ok ? '' : r.error.message);
    check('写进 error 日志', r.logs.some((l) => l.indexOf('ERROR') === 0));
  }

  console.log('\n[5] 返回 HTML（被拦截 / 无代理）');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: () => textResponse('<!DOCTYPE html><html></html>', 200),
    });
    check('提示不是 JSON', !r.ok && /不是 JSON/.test(r.error.message), r.ok ? '' : r.error.message);
  }

  console.log('\n[6] 接口 error:true');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: {},
      fetchImpl: () => jsonResponse({ error: true, message: '该作品无法浏览', body: [] }),
    });
    check('透出 pixiv 的原始报错', !r.ok && /该作品无法浏览/.test(r.error.message), r.ok ? '' : r.error.message);
  }

  console.log('\n[7] Cookie 清洗');
  {
    let sentCookie = null;
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/149053843',
      settings: { cookie: '  Cookie: PHPSESSID=abc; device_token=def;  ' },
      fetchImpl: (target, opts) => {
        sentCookie = opts.headers.cookie;
        return target.indexOf('/pages') >= 0 ? jsonResponse(PAGES) : jsonResponse(META);
      },
    });
    check('解析时带上清洗后的 cookie', r.ok && sentCookie === 'PHPSESSID=abc; device_token=def', String(sentCookie));
  }

  console.log('\n[8] 非法链接');
  {
    const r = await runResolve({
      url: 'https://www.pixiv.net/artworks/',
      settings: {},
      fetchImpl: () => jsonResponse(PAGES),
    });
    check('报“解析不出作品 ID”', !r.ok && /作品 ID/.test(r.error.message), r.ok ? '' : r.error.message);
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败\n');
  process.exit(fail ? 1 : 0);
})();
