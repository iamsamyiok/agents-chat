# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；更早版本历史见 [npm versions](https://www.npmjs.com/package/agents-chat-cli?activeTab=versions)。

## [3.53.2] - 2026-12-26

### Changed
- **依赖诚实化**：`@larksuiteoapi/node-sdk` 与 `axios` 移入 `optionalDependencies`（仅飞书桥接需要），`npm i -g agents-chat-cli --omit=optional` 即得真零依赖安装；桥接缺依赖时优雅关闭并提示安装命令
- npm description 改为英文卖点前置（GEO 二轮），keywords 增补 `openai`/`anthropic`/`mcp`/`vibe-coding`

### Added
- README 首屏演示动图（GitHub 与 npm 页均可渲染）+ 竞品对比表 + [英文版 README](README.en.md)
- MIT LICENSE 文件（此前仅 package.json 声明）
- 测试 CI（Node 18/20/22 矩阵）与 npm 发布工作流（tag 触发，与 exe 构建同步出 Release）

### Fixed
- GitHub Release 与 npm 版本脱节：自本版起 tag 同步触发 npm 发布 + exe 构建，exe 用户不再落后三个月

## [3.53.1] - 2026-12-12

- 文档双语头部 + 生态互链 + star 徽章（npm 3.53.1）

## [3.53.0] - 2026-12-08

- GEO 优化：徽章 / FAQ / 日期 / 英文摘要行 + npm 元数据（keywords/description）

## [3.52.1] - 2026-09-12

- 维护版本（详见 npm versions 页）

## [3.52.0] - 2026-09-12

- 维护版本（详见 npm versions 页）
