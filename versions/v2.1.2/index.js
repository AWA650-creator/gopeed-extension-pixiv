/**
 * Gopeed Pixiv 下载扩展 v2.1.0
 *
 * 相比 v2.0.0 新增：
 *   1. 下载收藏夹：/users/{id}/bookmarks/artworks
 *   2. 下载作者全部作品：/users/{id}
 *   3. 抓「发现」推荐：/discovery
 *   4. 避免重复下载（记录作品 ID，可开关、可手工编辑）
 *   5. 备份 / 恢复：/pixiv-dl/backup + 设置里粘贴恢复
 *
 * 安装地址（多版本子目录）：
 *   https://github.com/AWA650-creator/gopeed-extension-pixiv#versions/v2.1.0
 *
 * 数据来源：pixiv 网页版官方 ajax 接口
 *   /ajax/illust/{id}/pages            每页原图地址
 *   /ajax/illust/{id}                  标题
 *   /ajax/user/{id}                   作者昵称
 *   /ajax/user/{id}/illusts/bookmarks  收藏列表
 *   /ajax/user/{id}/profile/all        作者全部作品 ID
 *   /ajax/discovery/artworks           「发现」推荐
 */

var AJAX_BASE = 'https://www.pixiv.net';
var VERSION = '2.1.2';
var DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Gopeed 单次解析默认 60 秒超时，这里留 15 秒余量给收尾 */
var TIME_BUDGET_MS = 45000;

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function str(v) {
  return v === null || v === undefined ? '' : String(v);
}

function getSetting(name, fallback) {
  var settings = gopeed.settings || {};
  var v = settings[name];
  if (v === null || v === undefined) return fallback;
  // 手机上很容易在输入框里留个空格/换行，这里统一去掉首尾空白
  if (typeof v === 'string') v = v.trim();
  if (v === '') return fallback;
  return v;
}

function numSetting(name, fallback, min, max) {
  var n = Number(getSetting(name, fallback));
  if (!isFinite(n)) n = fallback;
  n = Math.floor(n);
  if (n < min) n = min;
  if (n > max) n = max;
  return n;
}

function boolSetting(name, fallback) {
  var v = getSetting(name, fallback);
  if (typeof v === 'boolean') return v;
  var s = str(v).toLowerCase();
  if (s === 'false' || s === '0') return false;
  if (s === 'true' || s === '1') return true;
  return fallback;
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

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

/** 2026-12-22 15:30 这种给人看的时间 */
function stamp() {
  var d = new Date();
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    '_' +
    pad2(d.getHours()) +
    pad2(d.getMinutes())
  );
}

function dayStamp() {
  var d = new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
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

/** 文件名 / 文件夹名安全化 */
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

/** 把设置里那一串 ID 拆成数组 */
function parseIdList(raw) {
  var s = str(raw);
  if (!s) return [];
  var parts = s.split(/[^0-9]+/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] && parts[i].length >= 4) out.push(parts[i]);
  }
  return out;
}

/** 简易签名，用来判断「恢复数据」是不是新粘贴的一份 */
function signature(s) {
  var h = 5381;
  for (var i = 0; i < s.length; i++) {
    h = (h * 33 + s.charCodeAt(i)) & 0x7fffffff;
  }
  return s.length + ':' + h;
}

/** 读 URL 参数（不依赖 URL 类，Gopeed 里更稳） */
function queryParam(url, name) {
  var m = str(url).match(new RegExp('[?&]' + name + '=([^&#]+)', 'i'));
  return m ? decodeURIComponent(m[1]) : '';
}

/* ------------------------------------------------------------------ */
/* pixiv 接口请求                                                      */
/* ------------------------------------------------------------------ */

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
        : '（这个内容需要登录才能看，请在扩展设置里填入 pixiv Cookie）';
    } else if (resp.status === 404) {
      hint = '（内容不存在或已被删除）';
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
        (cookie ? '' : '（若是受限内容，请在设置里填入 Cookie）')
    );
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* 去重记录（gopeed.storage 持久化）                                    */
/* ------------------------------------------------------------------ */

var seenCache = null;

async function loadSeen() {
  if (seenCache) return seenCache;
  var map = {};
  try {
    var raw = await gopeed.storage.get('seen');
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') map = parsed;
    }
  } catch (e) {
    log('warn', '读取去重记录失败，按空记录继续：' + (e && e.message ? e.message : e));
  }
  seenCache = map;
  return map;
}

async function saveSeen(map) {
  try {
    await gopeed.storage.set('seen', JSON.stringify(map));
  } catch (e) {
    log('error', '保存去重记录失败：' + (e && e.message ? e.message : e));
  }
}

/** 把设置里手工写的「已下载 ID」也并进来（只在内存里并，不写回存储） */
function mergeManualIds(seen) {
  var manual = parseIdList(getSetting('dedupIds', ''));
  for (var i = 0; i < manual.length; i++) {
    if (!seen[manual[i]]) seen[manual[i]] = { b: 'manual', t: '' };
  }
  return seen;
}

function countSeen(map) {
  var n = 0;
  for (var k in map) if (Object.prototype.hasOwnProperty.call(map, k)) n++;
  return n;
}

/* ------------------------------------------------------------------ */
/* 恢复（把用户粘贴的备份 / ID 列表导入）                                */
/* ------------------------------------------------------------------ */

function mapBucketLabel(b) {
  if (b === 'bookmark') return '用户收藏';
  if (b === 'author') return '作者作品';
  if (b === 'discovery') return '发现';
  return '指定下载';
}

async function applyRestoreIfNeeded() {
  var raw = str(getSetting('restoreData', '')).trim();
  if (!raw) return;

  var sig = signature(raw);
  try {
    var last = await gopeed.storage.get('restoreSig');
    if (last === sig) return;
  } catch (e) {
    last = '';
  }

  var entries = null;
  if (raw.charAt(0) === '{') {
    var json;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      throw new Error('恢复失败：粘贴的内容像 JSON，但解析不了（可能是复制时少了一段）');
    }
    if (json && json.seen && typeof json.seen === 'object') {
      entries = json.seen;
    } else if (json && json.ids && typeof json.ids === 'object') {
      entries = json.ids;
    } else {
      throw new Error('恢复失败：这是 JSON，但里面没有 seen / ids 字段，不像是本扩展的备份');
    }
  } else if (raw.charAt(0) === '[') {
    var arr = JSON.parse(raw);
    entries = {};
    for (var i = 0; i < arr.length; i++) entries[str(arr[i])] = { b: 'direct' };
  } else {
    entries = {};
    var ids = parseIdList(raw);
    for (var j = 0; j < ids.length; j++) entries[ids[j]] = { b: 'direct' };
  }

  var map = await loadSeen();
  var merged = 0;
  for (var id in entries) {
    if (!Object.prototype.hasOwnProperty.call(entries, id)) continue;
    if (!/^\d{4,}$/.test(id)) continue;
    var v = entries[id];
    if (!map[id]) merged++;
    map[id] = typeof v === 'string' ? { b: v } : v && typeof v === 'object' ? { b: str(v.b || 'direct'), t: str(v.t || '') } : { b: 'direct' };
  }
  await saveSeen(map);
  try {
    await gopeed.storage.set('restoreSig', sig);
  } catch (e) {
    /* 忽略 */
  }
  log('info', '恢复完成：新增 ' + merged + ' 条记录，去重库现在共 ' + countSeen(map) + ' 条');
}

/* ------------------------------------------------------------------ */
/* 备份（用 blob 造一个 json 文件，交给 Gopeed 下载）                     */
/* ------------------------------------------------------------------ */

var BUCKET_DIRS = {
  指定下载: 'direct',
  direct: 'direct',
  用户收藏: 'bookmark',
  bookmark: 'bookmark',
  作者作品: 'author',
  author: 'author',
  发现: 'discovery',
  discovery: 'discovery',
};

function wantedBuckets() {
  var raw = str(getSetting('backupDirs', '全部')).trim();
  if (!raw || raw === '全部' || raw.toLowerCase() === 'all') return null;
  var parts = raw.split(/[^0-9A-Za-z\u4e00-\u9fa5]+/);
  var out = {};
  var any = false;
  for (var i = 0; i < parts.length; i++) {
    var b = BUCKET_DIRS[parts[i]];
    if (b) {
      out[b] = true;
      any = true;
    }
  }
  if (!any) {
    log('warn', '备份目录过滤写的是「' + raw + '」，没认出来，本次备份全部目录');
    return null;
  }
  return out;
}

async function resolveBackup(ctx, cfg) {
  var map = await loadSeen();
  var filter = wantedBuckets();
  var picked = {};
  var all = 0;
  var kept = 0;
  for (var id in map) {
    if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
    all++;
    var entry = map[id] || {};
    var b = str(entry.b || 'direct');
    if (filter && !filter[b]) continue;
    picked[id] = entry;
    kept++;
  }

  var settings = {};
  var names = ['cookie', 'userAgent', 'withTitle', 'discoveryLimit', 'batchLimit', 'discoveryMode', 'dedupEnabled', 'dedupIds', 'forceIds', 'backupDirs'];  for (var i = 0; i < names.length; i++) {
    settings[names[i]] = getSetting(names[i], '');
  }
  // Cookie 是隐私，备份里只记长度不记内容
  if (settings.cookie) settings.cookie = '<已隐藏，共 ' + settings.cookie.length + ' 字符>';

  var payload = {
    format: 'gopeed-pixiv-backup',
    version: VERSION,
    exportedAt: dayStamp() + ' ' + stamp().slice(-5),
    note: 'seen 里的每一项都是一个已下载过的作品 ID；删掉某项 = 允许它重新下载',
    settings: settings,
    seen: picked,
  };
  var json = JSON.stringify(payload, null, 2);

  var encoder = new TextEncoder();
  var bytes = encoder.encode(json);
  var blobUrl;
  try {
    blobUrl = await gopeed.runtime.blob.createObjectURL(new Blob([json], { type: 'application/json' }), {
      size: bytes.byteLength,
      contentType: 'application/json',
    });
  } catch (e) {
    throw new Error('生成备份文件失败（当前 Gopeed 版本可能不支持 blob 接口）：' + (e && e.message ? e.message : e));
  }

  ctx.res = {
    name: '',
    files: [
      {
        name: 'pixiv备份_' + stamp() + '.json',
        size: bytes.byteLength,
        req: { url: blobUrl },
      },
    ],
  };
  log('info', '备份已生成：' + kept + '/' + all + ' 条记录，' + bytes.byteLength + ' 字节' + (filter ? '（已按目录过滤）' : ''));
  if (kept === 0) log('warn', '注意：这次备份里没有任何已下载记录（可能还没下载过东西，或过滤条件太窄）');
  void cfg;
}

/* ------------------------------------------------------------------ */
/* 去重库查看：pixiv-dl/stats 把内部记录导成 json，人眼能查                */
/* ------------------------------------------------------------------ */

async function resolveStats(ctx) {
  var map = await loadSeen();
  var byBucket = { direct: 0, bookmark: 0, author: 0, discovery: 0, manual: 0 };
  var list = [];
  for (var id in map) {
    if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
    var entry = map[id] || {};
    var b = str(entry.b || 'direct');
    byBucket[b] = (byBucket[b] || 0) + 1;
    list.push({ id: id, from: mapBucketLabel(b), day: str(entry.t || '') });
  }
  list.sort(function (a, b) {
    if (a.day === b.day) return a.id < b.id ? 1 : -1;
    return a.day < b.day ? 1 : -1;
  });

  var payload = {
    format: 'gopeed-pixiv-seen',
    version: VERSION,
    savedAt: dayStamp() + ' ' + stamp().slice(-5),
    total: countSeen(map),
    byBucket: byBucket,
    note: '这里才是「避免重复下载」真正记着的内容。设置页那个「已下载 ID（可手工编辑/追加）」框只显示你手填的部分，不会回显这里的记录，空着是正常的。',
    ids: list,
  };
  var json = JSON.stringify(payload, null, 2);
  var bytes = new TextEncoder().encode(json);
  var blobUrl;
  try {
    blobUrl = await gopeed.runtime.blob.createObjectURL(new Blob([json], { type: 'application/json' }), {
      size: bytes.byteLength,
      contentType: 'application/json',
    });
  } catch (e) {
    throw new Error('生成去重记录文件失败（这个 Gopeed 版本的 blob 接口不可用）：' + (e && e.message ? e.message : e));
  }

  ctx.res = {
    name: '',
    files: [{ name: 'pixiv去重记录_' + stamp() + '.json', size: bytes.byteLength, req: { url: blobUrl } }],
  };
  log(
    'info',
    '去重库共 ' + payload.total + ' 条：指定下载 ' + byBucket.direct + ' / 用户收藏 ' + byBucket.bookmark +
      ' / 作者作品 ' + byBucket.author + ' / 发现 ' + byBucket.discovery + ' / 手工 ' + byBucket.manual
  );
}

/* ------------------------------------------------------------------ */
/* 作品解析                                                            */
/* ------------------------------------------------------------------ */

/** 取一个作品的全部原图 -> { title, pageCount, files[] } */
async function buildArtwork(id, cfg, knownTitle) {
  var pagesPayload = await pixivGetJson('/ajax/illust/' + id + '/pages?lang=zh', cfg);
  var pages = pagesPayload ? pagesPayload.body : null;
  if (!pages || !pages.length) {
    throw new Error('作品 ' + id + ' 没有解析出任何页面（可能已删除、或需要 Cookie）');
  }

  var title = str(knownTitle);
  if (cfg.withTitle && !title) {
    try {
      var metaPayload = await pixivGetJson('/ajax/illust/' + id + '?lang=zh', cfg);
      var meta = metaPayload ? metaPayload.body : null;
      if (meta) title = str(meta.illustTitle || meta.title);
    } catch (e) {
      log('warn', '作品 ' + id + ' 取标题失败，用 ID 命名：' + (e && e.message ? e.message : e));
    }
  }

  var files = [];
  for (var i = 0; i < pages.length; i++) {
    var page = pages[i] || {};
    var original = page.urls ? str(page.urls.original) : '';
    if (!original) {
      log('warn', '作品 ' + id + ' 第 ' + (i + 1) + ' 页没有 original 地址，已跳过');
      continue;
    }
    var name = id;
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
            'user-agent': cfg.userAgent,
          },
        },
      },
    });
  }

  if (!files.length) throw new Error('作品 ' + id + ' 里没有可下载的图片');
  return { title: title, pageCount: files.length, files: files };
}

/** 作品的文件夹名：[标题]_[ID]，取不到标题就只用 ID */
function folderForArtwork(id, title, withTitle) {
  if (withTitle && title) return safeName(title, 40) + '_' + id;
  return id;
}

/* ------------------------------------------------------------------ */
/* 收藏夹                                                              */
/* ------------------------------------------------------------------ */

async function getUserName(userId, cfg) {
  try {
    var payload = await pixivGetJson('/ajax/user/' + userId + '?lang=zh', cfg);
    var body = payload ? payload.body : null;
    if (body && body.name) return str(body.name);
  } catch (e) {
    log('warn', '取用户 ' + userId + ' 昵称失败：' + (e && e.message ? e.message : e));
  }
  return '';
}

/** 收藏列表里每个作品的 id + 标题（标题可能为空） */
function worksFromBookmarkPayload(payload) {
  var body = payload ? payload.body : null;
  var works = (body && body.works) || [];
  var out = [];
  for (var i = 0; i < works.length; i++) {
    var w = works[i] || {};
    var id = str(w.illustId || w.id || w.illust_id);
    if (!/^\d+$/.test(id)) continue;
    out.push({ id: id, title: str(w.illustTitle || w.title) });
  }
  return { total: body && body.total ? Number(body.total) : 0, works: out };
}

async function resolveBookmarks(ctx, userId, cfg, seen) {
  var offset = 0;
  try {
    offset = Number((await gopeed.storage.get('cursor:bm:' + userId)) || 0) || 0;
  } catch (e) {
    offset = 0;
  }

  var pageSize = Math.max(cfg.batchLimit, 20);
  // 多备 6 个候选：坏作品不占名额，后面会自动补上
  var wantPool = cfg.batchLimit + 6;
  var picked = [];
  var total = 0;
  var rounds = 0;
  var scan = offset;

  while (picked.length < wantPool && rounds < 8) {
    rounds++;
    var payload = await pixivGetJson(
      '/ajax/user/' + userId + '/illusts/bookmarks?tag=&offset=' + scan + '&limit=' + pageSize + '&rest=show&lang=zh',
      cfg
    );
    var page = worksFromBookmarkPayload(payload);
    total = page.total || total;
    if (!page.works.length) {
      log('info', '收藏列表已经到头了（offset=' + scan + '）');
      break;
    }

    var usedThisPage = 0;
    for (var i = 0; i < page.works.length && picked.length < wantPool; i++) {
      var w = page.works[i];
      usedThisPage = i + 1;
      if (isSeen(seen, w.id, cfg)) continue;
      picked.push({ id: w.id, title: w.title, raw: scan + i });
    }
    scan += usedThisPage || page.works.length;
    if (picked.length < wantPool) {
      log('info', '这一页挑完了，继续往后翻（offset=' + scan + '）');
    }
    if (Date.now() > cfg.deadline) {
      log('warn', '快到 Gopeed 的单次解析时限了，先停在这里，下次接着来');
      break;
    }
  }

  var userName = await getUserName(userId, cfg);
  var folder = safeName(userName || ('用户' + userId), 40) + '的收藏夹';

  var collected = await collectArtworks(picked, cfg, '收藏');
  var files = collected.files;
  var done = collected.done;

  if (!files.length) {
    throw new Error(
      '没有可下载的新作品：收藏夹里 ' + (total || '未知') + ' 个作品，本次筛出来的都已经下载过了。' +
        '（想重新下载请在设置里加进「强制重下 ID」，或关掉「避免重复下载」）'
    );
  }

  // 只有真正尝试过的那些才推进翻页位置，没试到的下次还会碰到
  if (collected.tried > 0 && picked[collected.tried - 1]) offset = picked[collected.tried - 1].raw + 1;
  else offset = scan;

  await markSeenIds(seen, done, 'bookmark');
  try {
    await gopeed.storage.set('cursor:bm:' + userId, String(offset));
  } catch (e) {
    /* 忽略 */
  }

  log('info', '收藏夹汇总：挑 ' + picked.length + ' 个 → 尝试 ' + collected.tried + ' 个 → 成功 ' + done.length + ' / 失败 ' + (collected.tried - done.length) + '（' + summarizeFails(collected.fails) + '）');
  var finalFolder = done.length === 1 ? folderForArtwork(done[0].id, done[0].title, cfg.withTitle) : folder;
  ctx.res = { name: finalFolder, files: files };
  log('info', '收藏夹解析完成：' + done.length + ' 个作品 / ' + files.length + ' 个文件，文件夹「' + finalFolder + '」');
}

/* ------------------------------------------------------------------ */
/* 作者全部作品                                                        */
/* ------------------------------------------------------------------ */
async function authorAllIds(userId, cfg) {
  var payload = await pixivGetJson('/ajax/user/' + userId + '/profile/all?lang=zh', cfg);
  var body = payload ? payload.body : null;
  if (!body) return [];
  var groups = body.illusts || body.manga || {};
  var months = [];
  for (var m in groups) if (Object.prototype.hasOwnProperty.call(groups, m)) months.push(m);
  months.sort().reverse();
  var ids = [];
  for (var i = 0; i < months.length; i++) {
    var arr = groups[months[i]] || [];
    for (var j = 0; j < arr.length; j++) if (/^\d+$/.test(str(arr[j]))) ids.push(str(arr[j]));
  }
  if (!ids.length && Array.isArray(body.illusts)) {
    for (var k = 0; k < body.illusts.length; k++) ids.push(str(body.illusts[k]));
  }
  return ids;
}

async function resolveAuthor(ctx, userId, cfg, seen) {
  var all = await authorAllIds(userId, cfg);
  if (!all.length) throw new Error('作者 ' + userId + ' 的作品列表是空的（可能已注销、或需要 Cookie）');
  log('info', '作者 ' + userId + ' 一共有 ' + all.length + ' 个作品');

  var cursor = 0;
  try {
    cursor = Number((await gopeed.storage.get('cursor:au:' + userId)) || 0) || 0;
  } catch (e) {
    cursor = 0;
  }
  if (cursor >= all.length) cursor = 0;

  var picked = [];
  var scanned = 0;
  while (picked.length < cfg.batchLimit + 6 && cursor < all.length) {
    var id = all[cursor];
    cursor++;
    scanned++;
    if (isSeen(seen, id, cfg)) continue;
    picked.push(id);
    if (Date.now() > cfg.deadline) break;
  }

  var userName = await getUserName(userId, cfg);
  var folder = safeName(userName || ('作者' + userId), 40) + '的作品';

  var items = [];
  for (var k = 0; k < picked.length; k++) items.push({ id: picked[k], title: '' });
  var collected = await collectArtworks(items, cfg, '作品');
  var files = collected.files;
  var done = collected.done;

  if (!files.length) {
    throw new Error(
      '这次没有新作品可下：作者共 ' + all.length + ' 个，已经扫到第 ' + cursor + ' 个。' +
        '（全部下完的话，把「强制重下 ID」写上对应 ID，或关掉「避免重复下载」）'
    );
  }
  // 只推进到真正尝试过的位置，没试到的下次还会碰上
  cursor -= picked.length - collected.tried;
  if (cursor < 0) cursor = 0;

  await markSeenIds(seen, done, 'author');
  try {
    await gopeed.storage.set('cursor:au:' + userId, String(cursor));
  } catch (e) {
    /* 忽略 */
  }

  log('info', '作者汇总：挑 ' + picked.length + ' 个 → 尝试 ' + collected.tried + ' 个 → 成功 ' + done.length + ' / 失败 ' + (collected.tried - done.length) + '（' + summarizeFails(collected.fails) + '）');
  var finalFolder = done.length === 1 ? folderForArtwork(done[0].id, done[0].title, cfg.withTitle) : folder;
  ctx.res = { name: finalFolder, files: files };
  log('info', '作者解析完成：' + done.length + ' 个作品 / ' + files.length + ' 个文件，进度 ' + cursor + '/' + all.length);
}

/* ------------------------------------------------------------------ */
/* 发现                                                                */
/* ------------------------------------------------------------------ */
function worksFromDiscoveryPayload(payload) {
  var body = payload ? payload.body : null;
  var out = [];
  if (!body) return out;
  var rec = body.recommendedIllusts || [];
  var thumbs = (body.thumbnails && body.thumbnails.illust) || {};
  for (var i = 0; i < rec.length; i++) {
    var r = rec[i] || {};
    var id = str(r.illustId || r.id);
    if (!/^\d+$/.test(id)) continue;
    var t = thumbs[id] || {};
    out.push({ id: id, title: str(t.illustTitle || t.title) });
  }
  if (!out.length) {
    // 有些批次的 payload 只带缩略图字典，没有 recommendedIllusts，这里补一层兜底
    for (var key in thumbs) {
      if (!Object.prototype.hasOwnProperty.call(thumbs, key)) continue;
      var tid = str(key);
      if (!/^\d+$/.test(tid)) continue;
      var tt = thumbs[key] || {};
      out.push({ id: tid, title: str(tt.illustTitle || tt.title) });
    }
  }
  if (!out.length && body.illusts) {
    for (var j = 0; j < body.illusts.length; j++) {
      var it = body.illusts[j] || {};
      var iid = str(it.illustId || it.id);
      if (/^\d+$/.test(iid)) out.push({ id: iid, title: str(it.illustTitle || it.title) });
    }
  }
  return out;
}

async function fetchDiscovery(mode, limit, cfg) {
  var path = '/ajax/discovery/artworks?mode=' + mode + '&limit=' + limit + '&lang=zh';
  log('info', '发现请求：mode=' + mode + '，limit=' + limit + '，路径 ' + path);
  var payload = await pixivGetJson(path, cfg);
  return { works: worksFromDiscoveryPayload(payload), payload: payload };
}

async function resolveDiscovery(ctx, cfg, seen) {
  var modeRaw = str(getSetting('discoveryMode', 'all'));
  var mode = modeRaw.toLowerCase().replace(/\s+/g, '');
  if (mode !== 'all' && mode !== 'safe' && mode !== 'r18') {
    log('warn', '分级写的是「' + modeRaw + '」，没认出来，按 all 处理（可填 all / safe / r18）');
    mode = 'all';
  }
  var limit = numSetting('discoveryLimit', 20, 1, 30);

  var asked = mode;
  var got = await fetchDiscovery(asked, limit, cfg);
  if (!got.works.length && asked === 'r18') {
    log('warn', 'r18 这一批是空的，改用 all 再要一次（r18 需要 pixiv 设置里打开浏览限制）');
    asked = 'all';
    got = await fetchDiscovery(asked, limit, cfg);
  }
  if (!got.works.length) {
    if (mode === 'r18') {
      throw new Error(
        'r18 发现流拿不到内容。先去 pixiv 网页「设置 → 浏览限制」把 R-18 打开（要登录状态），再用同一个账号的 Cookie 试；已经打开还是空的话，把上面几行日志发我。'
      );
    }
    throw new Error('这次 pixiv 返回的推荐列表是空的（不是网络错误，就是这批没给东西）。过一会儿重新建一次任务试试。');
  }

  // 候选池 = 这一批里没下过的全部作品；坏作品由 collectArtworks 跳过
  var pool = [];
  var skipped = 0;
  for (var i = 0; i < got.works.length; i++) {
    if (isSeen(seen, got.works[i].id, cfg)) {
      skipped++;
      continue;
    }
    pool.push(got.works[i]);
  }
  log('info', '发现抓了 ' + got.works.length + ' 个，其中 ' + skipped + ' 个已经下过，剩下 ' + pool.length + ' 个候选（含坏作品，会自动跳过）');

  if (!pool.length) {
    throw new Error('这批「发现」都已经下载过了。等 pixiv 换一批推荐再来，或者等一会儿重新建一次任务。');
  }
  var collected = await collectArtworks(pool, cfg, '发现');
  var files = collected.files;
  var done = collected.done;

  log(
    'info',
    '发现汇总：要 ' + limit + ' 个 → 拿到 ' + got.works.length + ' 个 → 去重跳过 ' + skipped +
      ' → 尝试 ' + collected.tried + ' 个 → 成功 ' + done.length + ' / 失败 ' + (collected.tried - done.length) +
      '（' + summarizeFails(collected.fails) + '）' + (asked !== mode ? '｜r18 为空，已回退 all' : '')
  );
  if (collected.tried > done.length) {
    log('info', '被跳过的 ' + (collected.tried - done.length) + ' 个作品多半是已删除/私密/受限，已自动往后补，不影响这次结果');
  }

  if (!files.length) {
    throw new Error('这次试的 ' + collected.tried + ' 个作品全都没成，原因：' + summarizeFails(collected.fails) + '。可能是这一批恰好都是坏作品，再建一次任务就行。');
  }

  await markSeenIds(seen, done, 'discovery');
  var folder = done.length === 1 ? folderForArtwork(done[0].id, done[0].title, cfg.withTitle) : '发现_' + stamp();
  ctx.res = { name: folder, files: files };
  log('info', '发现解析完成：' + done.length + ' 个作品 / ' + files.length + ' 个文件，文件夹「' + folder + '」');
}

/* ------------------------------------------------------------------ */
/* 失败原因分类 / 汇总                                                 */
/* ------------------------------------------------------------------ */
function failKind(err) {
  var m = str(err && err.message ? err.message : err);
  if (/HTTP 403/.test(m)) return 'HTTP 403';
  if (/HTTP 404/.test(m)) return 'HTTP 404';
  if (/HTTP 429/.test(m)) return 'HTTP 429';
  if (/不是 JSON/.test(m)) return '返回网页而非 JSON';
  if (/网络层/.test(m)) return '连接失败';
  if (/没有解析出任何页面/.test(m)) return '取不到原图';
  if (/没有可下载的图片/.test(m)) return '无原图地址';
  return '其他';
}

function summarizeFails(fails) {
  var out = [];
  for (var k in fails) {
    if (!Object.prototype.hasOwnProperty.call(fails, k)) continue;
    out.push(k + '×' + fails[k]);
  }
  return out.length ? out.join('，') : '无';
}

function addFail(fails, err) {
  var k = failKind(err);
  fails[k] = (fails[k] || 0) + 1;
}

/** 值得再试一次的错（网络抽风、429、5xx、返回网页）；404/403 重试也没用，直接跳过 */
function worthRetry(err) {
  var m = str(err && err.message ? err.message : err);
  if (/HTTP 404/.test(m) || /HTTP 403/.test(m)) return false;
  if (/没有解析出任何页面|没有可下载的图片/.test(m)) return false;
  return true;
}

/** 单个作品失败一次再试一次；还不行就抛出去记账 */
async function buildArtworkRetry(id, cfg, knownTitle) {
  try {
    return await buildArtwork(id, cfg, knownTitle);
  } catch (first) {
    if (!worthRetry(first) || Date.now() > cfg.deadline) throw first;
    log('warn', '作品 ' + id + ' 第一次没成（' + failKind(first) + '），马上再试一次');
    return await buildArtwork(id, cfg, knownTitle);
  }
}

/**
 * 批量取作品。核心：失败的作品不占「单次处理作品数」的名额，
 * 会自动往后多试几个（最多 batchLimit*2+2 个），
 * 所以设成 1 的时候，遇到一个坏作品也不会整个任务挂掉。
 * items: [{ id, title }]
 */
async function collectArtworks(items, cfg, tag) {
  var files = [];
  var done = [];
  var fails = {};
  var wanted = Math.min(items.length, cfg.batchLimit);
  // 最多多试 6 个坏作品，再多就等下次任务了
  var maxTry = Math.min(items.length, cfg.batchLimit + 6);
  var tried = 0;
  var i = 0;
  while (i < items.length && done.length < wanted && tried < maxTry) {
    if (Date.now() > cfg.deadline) {
      log('warn', tag + '：快到单次解析时限了，剩下的下次接着来');
      break;
    }
    var item = items[i];
    i++;
    tried++;
    try {
      var art = await buildArtworkRetry(item.id, cfg, item.title);
      for (var f = 0; f < art.files.length; f++) files.push(art.files[f]);
      done.push({ id: item.id, title: art.title });
      log('info', tag + '作品 ' + item.id + ' 解析成功，' + art.pageCount + ' 个文件');
    } catch (e) {
      addFail(fails, e);
      log('warn', tag + '作品 ' + item.id + ' 解析失败，跳过（' + failKind(e) + '）：' + (e && e.message ? e.message : e));
    }
  }
  return { files: files, done: done, fails: fails, tried: tried, wanted: wanted };
}

/* ------------------------------------------------------------------ */
/* 去重判定                                                            */
/* ------------------------------------------------------------------ */
function isSeen(seen, id, cfg) {
  if (!cfg.dedupEnabled) return false;
  if (cfg.forceIds && cfg.forceIds[id]) return false;
  return !!seen[id];
}

async function markSeen(seen, ids, bucket) {
  if (!ids || !ids.length) return;
  var t = dayStamp();
  for (var i = 0; i < ids.length; i++) {
    seen[ids[i]] = { b: bucket, t: t };
  }
  await saveSeen(seen);
  log('info', '已把 ' + ids.length + ' 个作品 ID 记进去重库（共 ' + countSeen(seen) + ' 条）');
}

/** done 是 [{id, title}] 形式 */
async function markSeenIds(seen, done, bucket) {
  if (!done || !done.length) return;
  var ids = [];
  for (var i = 0; i < done.length; i++) ids.push(done[i].id);
  await markSeen(seen, ids, bucket);
}

/* ------------------------------------------------------------------ */
/* 单个作品                                                            */
/* ------------------------------------------------------------------ */
async function resolveSingle(ctx, artworkId, cfg, seen) {
  if (isSeen(seen, artworkId, cfg)) {
    throw new Error(
      '作品 ' + artworkId +
        ' 之前已经下载过了，这次就不重复下了。（想重下：在设置「强制重下 ID」里加上它，或关掉「避免重复下载」）'
    );
  }
  var art = await buildArtwork(artworkId, cfg);
  await markSeen(seen, [artworkId], 'direct');
  var folder = folderForArtwork(artworkId, art.title, cfg.withTitle);
  ctx.res = { name: folder, files: art.files };
  log('info', '解析成功：' + art.pageCount + ' 个文件，文件夹「' + folder + '」');
  if (art.pageCount === 1 && /ugoira/i.test(art.files[0].req.url)) {
    log('info', '这是动图（ugoira）作品，下载的是 pixiv 提供的 zip 原包');
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function parseTarget(rawUrl) {
  var s = str(rawUrl).split('#')[0];
  var pathPart = s.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0];
  var lower = pathPart.toLowerCase();

  if (lower.indexOf('/pixiv-dl/stats') >= 0) return { kind: 'stats' };
  if (lower.indexOf('/pixiv-dl/backup') >= 0) return { kind: 'backup' };
  if (lower.indexOf('/discovery') >= 0) return { kind: 'discovery' };

  var users = lower.match(/^\/users\/(\d+)/);
  if (users) {
    if (lower.indexOf('/bookmarks') >= 0) {
      return { kind: 'bookmarks', userId: users[1] };
    }
    return { kind: 'author', userId: users[1] };
  }

  var member = s.match(/[?&]id=(\d+)/i);
  if (/member\.php/i.test(lower) && member) return { kind: 'author', userId: member[1] };

  return { kind: 'artwork' };
}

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

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

gopeed.events.onResolve(async function (ctx) {
  var rawUrl = str(ctx && ctx.req ? ctx.req.url : '');
  log('info', 'v' + VERSION + ' onResolve 命中链接：' + rawUrl);

  try {
    await applyRestoreIfNeeded();

    var cfg = {
      userAgent: str(getSetting('userAgent', '')) || DEFAULT_UA,
      cookie: normalizeCookie(getSetting('cookie', '')),
      withTitle: boolSetting('withTitle', true),
      dedupEnabled: boolSetting('dedupEnabled', true),
      batchLimit: numSetting('batchLimit', 10, 1, 30),
      deadline: Date.now() + TIME_BUDGET_MS,
      forceIds: {},
    };

    var force = parseIdList(getSetting('forceIds', ''));
    for (var i = 0; i < force.length; i++) cfg.forceIds[force[i]] = true;

    var target = parseTarget(rawUrl);
    log('info', '识别为：' + target.kind + (target.userId ? '，用户 ' + target.userId : '') + '｜Cookie = ' + (cfg.cookie ? '已提供' : '未提供') + '｜去重 = ' + (cfg.dedupEnabled ? '开' : '关'));

    if (target.kind === 'stats') {
      await resolveStats(ctx);
      return;
    }
    if (target.kind === 'backup') {
      await resolveBackup(ctx, cfg);
      return;
    }

    var seen = mergeManualIds(await loadSeen());

    if (target.kind === 'discovery') {
      await resolveDiscovery(ctx, cfg, seen);
      return;
    }
    if (target.kind === 'bookmarks') {
      await resolveBookmarks(ctx, target.userId, cfg, seen);
      return;
    }
    if (target.kind === 'author') {
      await resolveAuthor(ctx, target.userId, cfg, seen);
      return;
    }

    var artworkId = extractArtworkId(rawUrl);
    if (!artworkId) throw new Error('没能从链接里解析出作品 ID，请确认是 pixiv 作品页链接：' + rawUrl);
    log('info', '作品 ID = ' + artworkId);
    await resolveSingle(ctx, artworkId, cfg, seen);
  } catch (e) {
    var msg = e && e.message ? e.message : str(e);
    log('error', '解析失败：' + msg);
    throw e;
  }
});
