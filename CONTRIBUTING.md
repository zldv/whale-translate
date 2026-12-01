# 贡献指南

感谢你愿意改进鲸译！

## 反馈问题

- 先搜索已有 Issue，避免重复
- 使用 Bug 模板，附上浏览器版本、网页地址、复现步骤和截图

## 提交代码

1. Fork 本仓库并克隆到本地
2. 新建分支：`git checkout -b feat/your-feature`
3. 保持现有风格：原生 JavaScript、无构建步骤、不引入依赖
4. 提交前检查语法：`node --check background.js` 等
5. 发起 Pull Request，说明改了什么、为什么

## 代码结构

- `background.js`：翻译引擎调度与缓存
- `content/content.js`：页面分析与译文注入
- `popup/`、`options/`：弹窗与设置页

## 注意

- 不要提交 API Key、个人配置或 `*.zip`
- 新增引擎请同时在设置页和 README 里补充说明
