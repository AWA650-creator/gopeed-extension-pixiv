# 版本目录

每个版本各自一个目录，互不影响。发新版就新开一个目录，旧版的文件不删不改。

- `2.0.0`：仓库根目录。安装地址 `https://github.com/AWA650-creator/gopeed-extension-pixiv`
- `2.1.0`：`versions/v2.1.0`。安装地址 `https://github.com/AWA650-creator/gopeed-extension-pixiv#versions/v2.1.0`

2.0.0 只能下一个作品。2.1.0 多了收藏夹、作者全部作品、发现页抓取、去重记录，还有备份恢复。

安装时把上面整条地址贴到 Gopeed 的「安装扩展」里，末尾 `#versions/v2.1.0` 不能删，它告诉 Gopeed 去子目录找 manifest。

升级：扩展的 author + name 没变，装新版就是原地升级，设置还在，Cookie 不用重填。装完详情页会显示 2.1.0，之后检查更新也比对这个子目录。

回退：想回 2.0.0 就用根目录那条地址重装。两个版本给的文件夹名不一样（2.0.0 是 `pixiv_{ID}`，2.1.0 是 `{标题}_{ID}`），但已经下好的旧文件不会被改名或删掉。
