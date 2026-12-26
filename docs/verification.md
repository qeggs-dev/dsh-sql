# 验证

本文档记录 dsh-sql 的验收项与实测结果。实机项在真实 DSH 中执行，不以单元测试代替。

## 1. 单元测试

在插件仓库目录执行：

```powershell
node --test-isolation=none --test tests/lifecycle.test.mjs tests/query.test.mjs tests/drivers.test.mjs tests/triggers.test.mjs tests/activity.test.mjs tests/transaction.test.mjs tests/table.test.mjs tests/routine.test.mjs tests/enhancements.test.mjs tests/access-routes.test.mjs tests/client-render.test.mjs tests/toolview.test.mjs tests/disconnect.test.mjs
```

预期：**145 项**全部通过。其中 `tests/toolview.test.mjs` 在 `node:vm` 中加载 `client.js`，覆盖 13 个 key 的 ToolView 注册、摘要模型、展开渲染与 DSH 0.4 的 `./client` 导入路径（包根为空 Host 入口时分回退行为）。

## 2. DSH 0.4.0-alpha.1 实机验收项

运行环境：DSH `0.4.0-alpha.1`，插件通过 profile 的 `link:` 安装启用。

### 2.1 ToolView（primitives `/client`）

1. 在一个已有 SQL 调用的会话里依次调用全部 13 个工具：`sql_lifespan_control`、`sql_access`、`sql_status`、`sql_query`、`sql_exec`、`sql_schema`、`sql_admin`、`sql_script`、`sql_trigger`、`sql_activity`、`sql_transaction`、`sql_table`、`sql_routine`。
2. 在页面 DOM 中统计 `.sql-tv-root`：每个工具都应出现；每个根节点内应有官方 `DisclosureRow`（`[data-disclosure-row="true"]`）、官方 `<svg data-icon>` 图标、非空 `.sql-tv-summary`。
3. 折叠摘要必须是该次调用传入的 `description`（操作描述），不是 SQL / 参数内容。
4. 点击展开一个 `sql_query`：应看到 SQL、输出与官方 Inspect 按钮；失败调用应保留描述为红色摘要，错误全文在展开输出中。
5. 页面不应出现 `[data-slot-error]`，客户端应带 `dsh-sql-toolview-style` 样式。

### 2.2 核心工具（临时 SQLite 库）

按顺序在临时 SQLite 实例上执行并核对结果：

| 步骤 | 工具 | 预期 |
| --- | --- | --- |
| 建库 | `sql_lifespan_control` (`create`) | 返回 `sql-N` 实例 |
| 建表 / 索引 / 视图 | `sql_table` (`create` / `create_index` / `create_view`) | 三条 DDL 成功 |
| 插入 | `sql_exec` | `changes` 等于插入行数，触发器会额外计数 |
| 查询 | `sql_query` | 返回列与行，结果与写入一致 |
| 结构 | `sql_schema`（表名 pattern） | 返回表与视图、列、主键、索引 |
| 维护 | `sql_admin` (`analyze`) | 成功 |
| 事务 | `sql_transaction` (`begin` / `savepoint` / `rollback_to` / `release` / `commit`) | 提交保留保存点之前的数据，回滚掉保存点之后的数据；`rollback_to` 后保存点仍在，可 `release` |
| 触发器 | `sql_trigger` (`create` / `list` / `drop`) | 插入后审计表收到新行，列表含触发器，删除成功 |
| 导出 / 导入 / 转储 | `sql_script` (`export` CSV / `import` CSV / `dump` all) | CSV 行数与内容一致；导入后聚合值正确；dump 含 schema 与数据 |
| 会话 | `sql_activity` (`list`) | SQLite 返回本地说明行 |
| 白名单 | `sql_access` (`list` / `remember`) | 记忆后条目数增加 |

PostgreSQL 侧：对已打开的记忆库实例调用 `sql_routine list`，应返回当前 schema 的函数/过程列表。

### 2.3 设置页与白名单管理

1. 通过左下角账号菜单 →「设置」打开设置面板，进入 **SQL 白名单** 区块（应有设置导航图标）。
2. `常规` 为默认标签：应显示 6 个数字输入（maxRows、maxBytes、maxTables、maxFileRows、busyTimeoutMs、connectTimeoutMs）与 4 个开关（allowOutsideWorkspace、MySQL 公钥抓取、TLS、证书校验），没有 checkbox；`scrollWidth === clientWidth` 且没有子元素越过容器右边界；无 `[data-slot-error]`。
3. 输入框应已填入当前生效值（例如 maxRows 为 200，六个数字输入非空）。
4. `白名单` 标签：列出已授权连接，每条带驱动、目标、添加时间、备注、短 hash 与 `移除` 按钮，无横向溢出。
5. 对一条临时条目点击 `移除`：出现「已移除该白名单条目。」提示，列表条数与 `GET /dsh-sql/api/access` 的 `count` 同步减少，只保留原有持久条目。
6. 在页面上下文调用 Host API：`GET /dsh-sql/api/access` → 200；`GET /dsh-sql/api/settings` → 200；`POST` `{"maxRows":180}` 返回 180；再次 `GET` 读到 180；`POST` `{"maxRows":200}` 恢复 200。

## 3. 实测记录

### 2026-12-27 · DSH 0.4.0-alpha.1

- 单元测试：`145/145` 通过（含 ToolView 0.4 `./client` 路径回归）。
- ToolView：13 个工具全部真实调用；页面统计到 **42 个** `.sql-tv-root`（13 种工具 key 全覆盖，含 1 个 `sql_routine` 错误态）。每个根节点都有官方 `DisclosureRow`、图标与非空描述摘要；`[data-slot-error]` 为 0。展开最新 `sql_query` 可见 SQL、输出、`检查` 按钮；错误态 `sql_routine` 的描述带 `sql-tv-error` 类。**PASS**
- 核心工具：临时 SQLite 库上完成建库、建表/索引/视图、插入、查询、schema pattern、analyze、事务保存点回滚/提交、触发器创建/触发/列表/删除、CSV 导出/导入、SQLite all dump、activity list；PostgreSQL `sql_routine list` 返回 6 个例程。所有结果与预期一致。**PASS**
- 设置页：`常规` 标签数据载入为 `200 / 262144 / 40 / 100000 / 5000 / 10000`，4 个开关状态 `false / false / false / true`；0 个 checkbox；无横向溢出（559/559）。`白名单` 标签 3 条记录、3 个移除按钮、无溢出；点击临时 SQLite 条目的 `移除` 后 UI 变为 2 条并显示已移除提示，API `count` 从 3 变为 2，剩余为原有 MEMORY.db 与 PostgreSQL 记忆库条目。API 探测：`GET access` 200、`GET settings` 200、`POST maxRows=180` 返回 180、回读 180、`POST maxRows=200` 恢复 200。**PASS**
- 环境备注：验收期间其他插件的并行测试曾触发过一次 DSH 重启（并非本插件执行）；重启后重新在 0.4 上完成设置页/ToolView/API 检查。并发负载下设置/白名单的 HTTP 响应偏慢（约 3–6 秒），但全部返回 200 且最终 UI 状态正确。
