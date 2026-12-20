# gopeed-extension-pixiv

给 [Gopeed](https://gopeed.com) 用的 pixiv 原图下载扩展。**不需要 webpack / babel 构建**，仓库拉下来就能直接装。

这个版本基于 [muzzii255/gopeed-extension-pixiv](https://github.com/muzzii255/gopeed-extension-pixiv) 的思路重写，修掉了原版装上去「看起来安装成功、实际不干活」的几个坑，并补上了 Cookie 支持。

---

## 修了原版哪些问题

| 问题 | 原版表现 | 现在 |
| --- | --- | --- |
| 链接匹配规则写错 | manifest 里是 `*://www.pixiv.net/*/artworks/*`，中间的 `*` 实际要求 `/artworks/` 前面**必须还有一段**，所以 README 自己写着支持的 `pixiv.net/artworks/xxx` 反而匹配不上 → 扩展根本不触发，Gopeed 退回内置 HTTP 下载，把**网页**当文件存下来 | 改成 `*artworks/*`，`artworks/xxx`、`/en/artworks/xxx`、`m.pixiv.net`、`/i/xxx`、`member_illust.php?illust_id=xxx` 全部命中 |
| 全程没有日志 | 源码里没有一句 `gopeed.logger`，所以扩展日志永远是空的，无从判断是没启动还是跑失败了 | 每一步都写日志：命中链接、作品 ID、Cookie 状态、页数、成功文件数、失败原因（带 HTTP 状态码和响应片段） |
| 不支持 Cookie | 裸 `fetch`，R-18 / 登录可见作品一律被拒，且只报一句 `Request failed: 403` | 设置里可填 Cookie，请求时自动带上（并自动清洗 `cookie:` 前缀、多余分号、换行） |
| 错误信息没用 | 只有 `Request failed: 403` / `No downloadable media found` | 403/401 提示填 Cookie、404 提示作品已删、429 提示限流、返回 HTML 提示可能被拦截或要代理、`error:true` 透出 pixiv 原文 |
| 命名混乱 | 只有一串文件名，多图分不清 | `作品ID_p页数_作品标题.扩展名`，非法字符自动替换，标题过长自动截断（可关） |

---

## 功能

- 一次解析整个作品，多图 / 漫画按页下载
- 文件名带作品标题，单图不带 `_p1`
- 动图（ugoira）下载 pixiv 提供的 zip 原包，并在日志里说明
- 图片请求只带 `referer`，**不把 Cookie 传给 `i.pximg.net`**，避免会话串到图片域名
- 所有设置项都能在 Gopeed 的扩展详情页里改，不用改代码

## 安装

### 装法说明

Gopeed 2.0 的扩展安装只有两条路（不是随便丢个 zip 就行）：

1. **填 Git 仓库地址**（桌面端、手机端都行）—— 用这个：

   ```
   https://github.com/AWA650-creator/gopeed-extension-pixiv
   ```

2. **开发模式指定本地目录**（桌面端才有，`devMode` 时传 Gopeed 所在机器上的绝对路径）

老版本 Gopeed 1.x 才支持「从本地文件/文件夹安装」，2.0 已经改成上面的方式。本仓库根目录同时有 `manifest.json` 和 `index.js`（入口就是根目录 `index.js`，没有 `dist/`、不需要构建），所以按第 1 条填仓库地址就能装上。

## 设置说明

扩展详情页 → 设置：

| 设置项 | 说明 |
| --- | --- |
| `Cookie` | 选填。填了才能下 R-18 / 仅登录可见作品。留空只能下公开作品 |
| `User-Agent` | 选填。留空用内置 Chrome UA；被频繁拒绝时可换成自己浏览器的 UA |
| `文件名带上作品标题` | 默认开。关掉则文件名只有 `作品ID_p页数` |

### Cookie 怎么拿

1. 浏览器登录 pixiv，随便打开一个作品页
2. 按 `F12` → Network（网络）→ 刷新页面
3. 点任意一个 `www.pixiv.net` 的请求 → Headers → Request Headers
4. 找到 `cookie:` 这一行，把冒号后面的**整串**复制
5. 粘进扩展的 `Cookie` 设置里，保存

整串形如 `PHPSESSID=xxxxx; device_token=yyyyy; ...`，直接粘就行，`cookie:` 前缀会自动去掉。

> Cookie 等同于登录态。填完不要随手截图外发；失效了（一般几个月）就重新复制一次。

## 常见问题

**下载下来是网页 / `.ehtml` / 一个 html 文件？**
说明这次请求根本没走扩展，Gopeed 用的是内置 HTTP 下载。确认两件事：

1. 链接是作品页链接（`artworks` / `i` / `member_illust.php` 三种形式都行）
2. 创建任务窗口里的「直接下载 / 跳过解析并立即创建任务」**没有勾上** —— Gopeed 2.0 新加的这个开关一勾，就完全跳过扩展解析

**扩展日志是空的？**
这个版本会写日志。如果依然一条都没有，说明 `onResolve` 没被调用（链接不匹配或扩展被禁用），而不是解析失败——失败会有 `ERROR` 行。

**日志里出现 HTTP 403？**
作品需要登录可见，填 Cookie；已经填了还 403，说明 Cookie 过期了，重新复制。

**地址栏复制出来的短链能用吗？**
`https://www.pixiv.net/artworks/149053843`、带 `/en/` 的、`m.pixiv.net` 的、`/i/` 的都能用。

**动图（ugoira）怎么不是 mp4？**
pixiv 只给 zip 帧包，转 mp4 需要 ffmpeg。本扩展直接下 zip，保持原样。

## 目录结构

```
manifest.json      扩展清单（含匹配规则、设置项）
index.js           扩展入口，纯 JS，无需构建
icons/pixiv.png    图标
test/run-tests.js  本地自测（node test/run-tests.js）
```

## 自测

```bash
node test/run-tests.js
```

会按 Gopeed v2.0.0 的 `pkg/util/matcher.go` 复刻匹配算法，验证各种 pixiv 链接能否命中；再用假的接口响应跑一遍解析流程，覆盖多图 / 单图 / 403 / 返回 HTML / `error:true` / Cookie 清洗 / 非法链接。

## 已知限制

- 只处理作品（插画 / 漫画 / 动图），不处理小说、收藏夹整页、画师全部作品批量
- 请求走 Gopeed 自己的网络，需要代理的环境请先给 Gopeed 配好代理（扩展不会读系统代理设置）
- pixiv 接口随时可能变，变了解析会直接报错并写进日志

## 更新日志

### 2.0.0
- 重写：修掉链接匹配规则导致扩展不触发的问题（这是「装好了但下载到网页」的根因）
- 新增 Cookie 设置，支持 R-18 / 登录可见作品
- 新增全流程日志，失败原因可读
- 新增作品标题命名、非法字符处理
- 新增 `/i/`、`member_illust.php`、`m.pixiv.net` 链接支持
- 图片请求与 ajax 请求分离：Cookie 只发给 `www.pixiv.net`

## License

MIT
