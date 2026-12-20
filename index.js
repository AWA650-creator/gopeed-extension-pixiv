/**
 * Gopeed Pixiv 下载扩展
 *
 * 支持链接：
 *   https://www.pixiv.net/artworks/123456789
 *   https://www.pixiv.net/en/artworks/123456789
 *   https://pixiv.net/artworks/123456789
 *   https://www.pixiv.net/i/123456789
 *   https://www.pixiv.net/member_illust.php?mode=medium&illust_id=123456789
 *   m.pixiv.net 移动版同款链接
 *
 * 数据来源：pixiv 官方 ajax 接口
 *   /ajax/illust/{id}/pages   -> 每一页的原图地址
 *   /ajax/illust/{id}         -> 作品标题、类型（用来命名）
 *
 * 说明：本文件不需要 webpack / babel 构建，直接就是扩展入口。
 */

var AJAX_BASE = 'https://www.pixiv.net';
var DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function str(v) {
  return v === null || v === undefined ? '' : String(v);
}

function getSetting(name, fallback) {
  var settings = gopeed.settings || {};
  var v = settings[name];
  if (v === null || v === undefined || v === '') return fallback;
  return v;
}

function log(level, message, extra) {
  try {
    var line = '[' + str(message) + ']';
    if (extra !== undefined) line += ' ' + JSON.stringify(extra);
    var logger = gopeed.logger || {};
    var fn = logger[level];
    if (typeof fn === 'function') fn(line);
  } catch (e) {
    /* 日志失败永远不能影响主流程 */
  }
}

/** 从各种形式的作品链接里取出作品 ID */
function extractArtworkId(rawUrl) {
  var s = str(rawUrl).split('#')[0];
  var m =
    s.match(/artworks\/(\d+)/i) ||
    s.match(/\/i\/(\d+)/i) ||
    s.match(/[?&]illust_id=(\d+)/i) ||
    s.match(/illust_id=(\d+)/i);
  if (m) return m[1];
  var nums = s.match(/\d{5,}/g);
  return nums && nums.length ? nums[nums.length - 1] : '';
}

/** 用户可能把整行 "cookie: xxx;" 贴进来，这里做清洗 */
function normalizeCookie(raw) {
  var s = str(raw).replace(/[\r\n]+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^cookie\s*:\s*/i, '');
  s = s.replace(/;\s*$/, '');
  s = s.replace(/;\s*;\s*/g, '; ');
  return s.trim();
}

/** 从原图地址里取扩展名 */
function extOf(url) {
  var clean = str(url).split('?')[0].split('#')[0];
  var m = clean.match(/\.([a-zA-Z0-9]+)$/);
  return m ? m[1].toLowerCase() : 'jpg';
}

/** 文件名安全化：去掉各平台非法字符，并限制长度 */
function safeName(input, maxLength) {
  var s = str(input)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  var limit = maxLength || 64;
  if (s.length > limit) s = s.slice(0, limit).trim();
  return s;
}

/* ------------------------------------------------------------------ */
/* pixiv 接口请求                                                      */
/* ------------------------------------------------------------------ */

/**
 * 请求 pixiv ajax 接口，并把各种失败翻译成看得懂的错误。
 * 成功返回解析后的 JSON；失败抛 Error（会被 Gopeed 记进扩展日志 + 任务报错）。
 */
async function pixivGetJson(path, options) {
  var ua = options.userAgent;
  var cookie = options.cookie;

  var headers = {
    accept: 'application/json',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    referer: AJAX_BASE + '/',
    'user-agent': ua,
    'x-requested-with': 'XMLHttpRequest',
  };
  if (cookie) headers.cookie = cookie;

  var resp;
  try {
    resp = await fetch(AJAX_BASE + path, { headers: headers, credentials: 'include' });
  } catch (e) {
    throw new Error(
      '连接 pixiv 失败（网络层）：' +
        (e && e.message ? e.message : e) +
        '。若所在网络需要代理，请先在 Gopeed 里配好代理。'
    );
  }

  var text = '';
  try {
    text = await resp.text();
  } catch (e) {
    text = '';
  }

  if (!resp.ok) {
    var hint = '';
    if (resp.status === 401 || resp.status === 403) {
      hint = cookie
        ? '（Cookie 已填写但依然被拒，可能已过期，请重新复制）'
        : '（该作品需要登录可见，请在扩展设置里填入 pixiv Cookie）';
    } else if (resp.status === 404) {
      hint = '（作品不存在或已被删除）';
    } else if (resp.status === 429) {
      hint = '（请求太频繁，被 pixiv 限流，过一会儿再试）';
    }
    throw new Error('pixiv 返回 HTTP ' + resp.status + hint + '｜响应片段：' + text.slice(0, 200));
  }

  var data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('pixiv 返回的不是 JSON，可能被拦截或需要代理｜响应片段：' + text.slice(0, 200));
  }

  if (data && data.error) {
    throw new Error(
      'pixiv 接口报错：' +
        (data.message || '未知错误') +
        (cookie ? '' : '（若是受限作品，请在设置里填入 Cookie）')
    );
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

gopeed.events.onResolve(async function (ctx) {
  var rawUrl = str(ctx && ctx.req ? ctx.req.url : '');
  log('info', 'onResolve 命中链接：' + rawUrl);

  try {
    var artworkId = extractArtworkId(rawUrl);
    if (!artworkId) {
      throw new Error('没能从链接里解析出作品 ID，请确认是 pixiv 作品页链接：' + rawUrl);
    }

    var userAgent = str(getSetting('userAgent', '')) || DEFAULT_UA;
    var cookie = normalizeCookie(getSetting('cookie', ''));
    var withTitle = getSetting('withTitle', true) !== false;

    log('info', '作品 ID = ' + artworkId + '｜Cookie = ' + (cookie ? '已提供' : '未提供'));

    // 1. 取每一页的原图地址
    var pagesPayload = await pixivGetJson('/ajax/illust/' + artworkId + '/pages?lang=zh', {
      userAgent: userAgent,
      cookie: cookie,
    });
    var pages = pagesPayload ? pagesPayload.body : null;
    if (!pages || !pages.length) {
      throw new Error('作品 ' + artworkId + ' 没有解析出任何页面（可能已删除、或需要 Cookie）');
    }
    log('info', '接口返回页数：' + pages.length);

    // 2. 取标题（只用于命名，失败不影响下载）
    var title = '';
    if (withTitle) {
      try {
        var metaPayload = await pixivGetJson('/ajax/illust/' + artworkId + '?lang=zh', {
          userAgent: userAgent,
          cookie: cookie,
        });
        var meta = metaPayload ? metaPayload.body : null;
        if (meta) title = str(meta.illustTitle || meta.title);
      } catch (e) {
        log('warn', '取作品标题失败，改用纯 ID 命名：' + (e && e.message ? e.message : e));
      }
    }

    // 3. 组装文件列表
    var files = [];
    for (var i = 0; i < pages.length; i++) {
      var page = pages[i] || {};
      var original = page.urls ? str(page.urls.original) : '';
      if (!original) {
        log('warn', '第 ' + (i + 1) + ' 页没有 original 地址，已跳过');
        continue;
      }
      var name = artworkId;
      if (pages.length > 1) name += '_p' + (i + 1);
      if (title) name += '_' + safeName(title, 60);
      name += '.' + extOf(original);

      files.push({
        name: name,
        req: {
          url: original,
          extra: {
            header: {
              // pximg 只认 referer；这里故意不回传 Cookie，避免会话串到图片域名
              referer: AJAX_BASE + '/',
              'user-agent': userAgent,
            },
          },
        },
      });
    }

    if (!files.length) {
      throw new Error('作品 ' + artworkId + ' 里没有可下载的图片');
    }

    if (files.length === 1 && /ugoira/i.test(files[0].req.url)) {
      log('info', '这是动图（ugoira）作品，下载的是 pixiv 提供的 zip 原包');
    }

    ctx.res = { name: 'pixiv_' + artworkId, files: files };
    log('info', '解析成功，共 ' + files.length + ' 个文件');
  } catch (e) {
    var msg = e && e.message ? e.message : str(e);
    log('error', '解析失败：' + msg);
    throw e;
  }
});
