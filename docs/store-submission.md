# 上架提交稿（复制到对应页面）

以下是将本插件提交到各 DSH 社区索引的现成内容，登录 GitHub 后直接粘贴即可。

---

## 一、给仓库打 topic（自动索引收录关键）

在 https://github.com/MoruTeaven/dsh-workspace-thumbnail-rail 页面右侧 "About" 栏点齿轮/Manage，
于 Topics 输入框依次添加并回车：

```
dsh-plugin
deepseek-harness
dsh
plugin
```

保存后，dsh.so（25,509 插件）与 dsh-plugin-catalog 等会自动抓取收录。

---

## 二、Open Plugin Market 提交（最大手动市场）

打开 https://github.com/polang233/dsh-plugin-index/issues/new?template=plugin-add.yml ，
按下面填写：

**插件地址 / Plugin link**
```
@moruteaven/dsh-workspace-thumbnail-rail
```

**简短说明 / Summary**
```
为 DeepSeek Harness 的每个工作区设置缩略图，并在侧栏与对话区之间加一条竖排工作区导航栏，点击即可切换工作区。支持缩略图/文字图标、会话搜索、置顶、归档、拖拽排序等。
```

**插件实际效果 / Plugin screenshots（可选）**
```
建议附 1–2 张：缩略图栏整体效果、右键设置缩略图面板。
```

**补充信息 / Additional details（可选）**
```
- 已发布 npm 1.0.0（MIT 许可）
- 源码仓库：https://github.com/MoruTeaven/dsh-workspace-thumbnail-rail
- 图标：仓库 docs/assets/plugin-icon.svg
- 测试通过 DSH 0.2.1+
```

提交后维护者审核通过即收录。

---

## 三、AllDSH / DSHSeek（可选，编辑审核）

这两个为编辑维护的人工审核索引，通常需联系维护者或在站点提交表单：
- AllDSH：https://alldsh.com/
- DSHSeek：https://dshseek.com/market/
