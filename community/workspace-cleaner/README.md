# 维护中心 (Maintenance Center / `workspace-cleaner`)

**Bridge 服务端维护中心**：集 **CleanMyMac 风格空间穿透**、**微信式媒体分类清理**、**按需 AI 研判**、**可恢复隔离区**、**Bridge 核心配置加密备份与跨机还原**、**用户空间 / 本地开发插件 / 管理员空间跨盘冷迁移** 于一体的服务端维护插件。

> **Maintenance Center** is an all-in-one server maintenance app for Bridge (`bridge >= 7.60`, `pluginApi: 3`): disk lens scanning, media categorization cleanup, on-demand AI inspection, reversible soft-delete quarantine, admin-only encrypted core config backup & cross-machine migration, and reversible cold-cutover disk migration.

---

## 核心功能模块

1. **空间穿透（Space Lens）**
   - 自适应穿透扫描普通用户沙箱、管理员工作空间与开发缓存（`.gemini`、`.claude`、Playwright、npm/pnpm/pip、系统临时目录等）。
   - 支持三档风险分级（安全可清理 / 需确认 / 硬保护）、按单个文件夹触发 **AI 语义研判**（支持 Bridge 内置模型与 DeepSeek 等 OpenAI 兼容接口）、直接打开服务端文件夹位置。

2. **媒体清理（Media Cleanup）**
   - 检索图片、视频、音频、压缩包等媒体资产，支持按类别与体积筛选、在线预览及批量清理。

3. **隔离区与文件夹保护锁（Quarantine & Protection Locks）**
   - 默认优先软删除至隔离区（跨盘自动校验搬迁并保留目录结构），支持过期自动释放与一键还原。
   - 内置多用户系统目录、隔离区、备份目录硬锁防误删，并支持管理员自定义临时/永久文件夹保护锁。

4. **服务备份（Bridge Core Backup & Restore，仅管理员）**
   - 支持按模块勾选（Skills、连接器、本地插件源码、多用户账号索引、基础环境清单等，**默认不含普通用户工作空间业务数据**）。
   - 提供 **AES-256-GCM 加密备份**（含敏感凭证）与 **脱敏备份** 两种模式，自动生成跨机一键还原脚本（`restore.mjs` / `restore.bat`）与迁移说明。

5. **空间迁移（Cross-Drive Cold Migration，仅管理员）**
   - 支持独立勾选迁移 **普通用户空间（`usersRoot`）**、**本地开发插件（`plugins.json -> local`）**（可按插件逐个勾选，自动语义去重防目录重名）、**管理员主工作空间（`vaultPath`）**。
   - **安全流程**：全量预检 → 在线热预同步（支持增量） → 生成停服冷切换脚本包与一键回滚脚本 → 停服切换重启 → 重启后自动健康核验 → 手动「确认留档」或「释放旧目录」。

---

## 权限与安全模型

- **普通注册成员**（可在设置中关闭）：仅可查看和清理**自己沙箱目录**下的文件与隔离区记录，不可调用 AI 研判，不可访问服务备份与空间迁移接口。
- **管理员 / Host**：拥有全局视角，可使用 AI 研判、配置管理、服务备份与空间迁移全部能力。
- **零本机硬编码路径**：首次安装时，`quarantineDir` 与 `backupDir` 留空即自动探测可用数据盘（Windows 优先 `D:` / `E:` / `C:` 下的 `BridgeCleanerTrash` 与 `BridgeBackups`；macOS / Linux 默认位于用户主目录 `~/BridgeCleanerTrash` 与 `~/BridgeBackups`），也可在插件设置页随时通过服务器文件夹选择器更改。

---

## 常用配置项说明

| 配置项 | 默认行为 | 说明 |
| --- | --- | --- |
| `members` | `true` | 是否允许普通注册成员使用本插件（仅限本人沙箱） |
| `quarantineDir` | 空（自动选盘） | 隔离区根目录，支持跨盘释放空间 |
| `quarantineDays` | `7` | 隔离区自动释放天数（1–90 天） |
| `backupDir` | 空（同隔离区盘） | Bridge 核心服务备份与迁移脚本包存放目录 |
| `includeDevCaches` | `true` | 是否默认扫描常见 AI 与开发者缓存目录 |
| `aiProvider` / `aiModel` | `bridge` | 空间穿透单目录 AI 研判模型设置（仅管理员可触发） |

---

## 许可协议

遵循社区插件发布规范。请勿在 Bridge 活跃写入期间直接执行冷切换批处理脚本；执行磁盘迁移前请先阅读页面上的预检报告并完成全量核对。
