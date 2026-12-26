# dsh-sql

给 Agent 用的通用 SQL 客户端：一个插件同时支持 **SQLite / MySQL / PostgreSQL**，所有访问都限定在已打开的实例上。

## 工具

| 工具 | 作用 |
| --- | --- |
| `sql_lifespan_control` | 打开 / 创建 / 关闭实例，按驱动类型填写不同参数 |
| `sql_access` | 管理白名单：`remember` 把已打开实例的 hash 落盘，下次免审批；`list` / `forget` |
| `sql_status` | 列出已打开实例、白名单和结果上限；不会隐式打开任何连接 |
| `sql_query` | 执行一条或多条 SQL（含 DDL/DML/PRAGMA），返回最后一个结果集；`explain` 查看计划 |
| `sql_exec` | 写入 / DDL / 多语句脚本，未自行管理事务时自动包一层事务 |
| `sql_schema` | 表 / 视图的列、外键、索引、触发器 |
| `sql_trigger` | 触发器列表 / 创建 / 删除 / 启用停用（PostgreSQL）；`raw` 直接执行 SQL |
| `sql_script` | `apply` / `dump` / `export` / `import` |
| `sql_admin` | 维护操作，按驱动能力裁剪 |
| `sql_activity` | 服务端会话列表 / kill（MySQL、PostgreSQL；SQLite 无会话） |
| `sql_transaction` | 跨工具调用的事务：begin / commit / rollback / savepoint / rollback_to / release |
| `sql_table` | 结构化 DDL：建表 / 删表 / 索引 / 视图；`raw` 直接执行 SQL |
| `sql_routine` | PostgreSQL 函数 list / create / drop；`raw` 直接执行 SQL |

每个工具都必填 `description`（一行，说明实例与本次目的），会显示在会话行并在结果里回显。

## ToolView

13 个工具都注册了 `tool.call.toolview` 的 keyed 自定义行：折叠时用官方 `DisclosureRow` 显示图标、中英文标题与本次调用的**操作描述**（工具必填的 `description` 参数，不是 SQL 或参数内容；仅当历史/部分调用没有描述时才回退到实例、操作、SQL 片段等上下文摘要）。展开后显示输入（SQL 语句含 `-- params`，其余为格式化 JSON）与输出（去掉回显的 reason，JSON 行自动缩进），并带官方 Inspect 按钮；运行中 / 成功 / 失败 / 停止沿用宿主行状态（失败时描述标红，错误全文在展开的输出里）。UI 复用 `@deepseek-ai/dsh-client-ui-primitives`：优先走 `./client` 子路径（DSH 0.4 起包根是空的 Host 入口，组件只在 `/client`），旧宿主回退到包根；两者都缺失时退回纯文本行。

## 打开实例

`sql_lifespan_control` 的 `op` 为 `open` 或 `create` 时，`driver` 决定参数：

- **sqlite**：`file`（相对会话目录或绝对路径，必须在沙箱内）；`create` 新建文件，`open` 要求文件已存在。
- **mysql**：`baseUrl`（如 `mysql://host:3306/db`）+ `username`；库名可写在 URL 路径里。
- **postgresql**：`baseUrl`（如 `postgresql://host:5432`）+ `username` + `database`。

返回的 `id` 是后续所有工具的唯一入口；`close` 也用它。没有打开实例时，`sql_query` / `sql_exec` / `sql_schema` / `sql_script` / `sql_admin` 一律报错，不会按路径偷偷打开文件。

## 审批与白名单

打开连接时，插件按「驱动 + 目标 + 用户名 + 库名（或 SQLite 文件）」算一个规范化 hash：

1. hash 已在白名单：直接打开，不弹审批。
2. 不在白名单：弹一次审批，只有 `allowed-once` 才继续；拒绝 / 取消 / 无审批服务都不会打开。
3. 打开成功后，用 `sql_access` 的 `remember` 传实例 `id`，hash 才会落到访问文件；不落盘则下次仍要审批。

默认访问文件：`$DSH_HOME/plugin-data/dsh-sql/access.json`；没有 `DSH_HOME` 时放在 `~/.dsh/dsh-sql/access.json`。`forget` 按 hash 删除。

## 密码

MySQL / PostgreSQL 的密码不经过工具参数，也不会出现在结果里：

1. 先按 `passwordKey`（默认 `SQL_<DRIVER>_<HOST>_PASSWORD`）从 DSH 凭据服务读取；
2. 再退回同名环境变量；
3. 都没有就报错并给出键名，提示先在 Settings → Credentials 里保存。

### MySQL 8 认证与 TLS

默认 `caching_sha2_password` 不抓取服务器 RSA 公钥（无 TLS 时抓取有 MITM 风险）。两种显式选择：

```yaml
mysqlAllowPublicKeyRetrieval: true   # 允许无 TLS 抓公钥，方便但有风险
mysqlSsl: true                       # 走 TLS；自签证书再加 mysqlSslRejectUnauthorized: false
```

## 自由模式

- `sql_query` 现在就是“执行 SQL”：支持多语句、DDL、DML、PRAGMA，返回最后一个有结果集的语句（没有结果集时返回空 rows）；`explain: true` 仍只接受单条并返回计划。
- `sql_table` / `sql_trigger` / `sql_routine` 都支持 `op: "raw"` + `sql`，直接执行整段 SQL，结构化字段在该 op 下忽略。
- 其余约束不变：SQLite 仍然拒绝 ATTACH、危险 PRAGMA 和读文件函数；打开实例仍需审批（白名单除外）。

## 触发器

`sql_trigger` 的 `op`：

- `list`：按表（可选）列出名称、表、时机、事件、body/definition；
- `create`：`name`、`table`、`timing`（before/after/instead_of）、`events`（insert/update/delete）必填；SQLite/MySQL 用 `body`，PostgreSQL 用已有的 `function`；
- `drop`：SQLite/MySQL 只需 `name`，PostgreSQL 还要 `table`；
- `enable` / `disable`：仅 PostgreSQL（`ALTER TABLE ... ENABLE/DISABLE TRIGGER`）。

标识符只接受简单名字（或 `schema.name`），DDL 由插件拼接并加引号，不接受整段裸 SQL。

MySQL 开启 binary log 时，非 SUPER 账号创建触发器需要服务器设置 `log_bin_trust_function_creators = 1`；这是服务端权限/配置，不是插件绕过。

## 会话与事务

- `sql_activity`：`list` 查看服务端会话（MySQL `information_schema.processlist`、PostgreSQL `pg_stat_activity`）；`kill` 按 `id` 结束会话（MySQL `KILL`；PostgreSQL `pg_cancel_backend`，`terminate: true` 时 `pg_terminate_backend`）。SQLite 没有服务端会话。
- `sql_transaction`：`begin` / `commit` / `rollback` / `savepoint` / `rollback_to` / `release`。事务跨工具调用保持；`sql_exec` 会加入当前事务，不再另开或回滚它。实例关闭时连接断开，服务端回滚未提交事务。

## 结构化 DDL

`sql_table` 用结构化的 `columns` 建表，避免手写类型差异：`integer` / `bigint` / `text` / `real` / `blob` / `boolean` / `timestamp` / `json` 映射到三种驱动；支持 `primaryKey`、`notNull`、`unique`、`default`、`autoIncrement`（SQLite 仅允许单列 INTEGER 主键）和复合主键。另有 `create_index` / `drop_index` / `create_view` / `drop_view`。`default` 与视图 `select` 是原始 SQL，按可信输入处理。

## 例程（PostgreSQL）

`sql_routine`：`list` / `create` / `drop`。`create` 从 `name`、`arguments`、`returns`、`language`、`body` 拼 `CREATE [OR REPLACE] FUNCTION`，`body` 作为 `$…$` 内的可信 SQL。`drop` 默认 `DROP FUNCTION`，可传 `kind: procedure` 或 `kind: routine`。

## 查询与文件增强

- `sql_query` 支持 `explain: true`（SQLite `EXPLAIN QUERY PLAN`、MySQL `EXPLAIN`、PostgreSQL `EXPLAIN (FORMAT JSON)`）；只读检查针对内层语句。
- `sql_script import` 支持 `format: csv`（按扩展名推断；RFC4180，首行表头，空字段为 NULL）。
- MySQL / PostgreSQL 的 `sql_schema` 支持 `*` → `%`、`%`/`_` LIKE。
- `sql_script dump`：SQLite 支持 schema/data/all；MySQL 支持 schema-only（`SHOW CREATE TABLE`），PostgreSQL 支持 schema-only（`pg_attribute` + 主键，不含其他索引/外键/序列/触发器）；MySQL/PG 的 data/all 会拒绝。

## 各驱动能力

| 能力 | SQLite | MySQL | PostgreSQL |
| --- | --- | --- | --- |
| 查询 / 执行 / schema | ✅ | ✅ | ✅ |
| `sql_script` apply / export / import | ✅ | ✅ | ✅ |
| `sql_script` dump | ✅ | ✅（schema-only） | ✅（schema-only） |
| vacuum | ✅ | — | ✅ |
| analyze / optimize | ✅ | ✅ | ✅ |
| integrity_check | ✅ | ✅（CHECK TABLE） | — |
| 触发器 list / create / drop | ✅ | ✅ | ✅ |
| 触发器 enable / disable | — | — | ✅ |
| 会话 list / kill | — | ✅ | ✅ |
| 跨调用事务 | ✅ | ✅ | ✅ |
| 结构化建表 / 索引 / 视图 | ✅ | ✅ | ✅ |
| 例程 list / create / drop | — | — | ✅ |
| `sql_query` explain | ✅ | ✅ | ✅ |
| `sql_script import` CSV | ✅ | ✅ | ✅ |
| quick_check / foreign_key_check / wal_checkpoint | ✅ | — | — |
| backup | ✅（serialize） | — | — |

不支持的操作会明确报 `op ... is not supported for <driver>`，不会静默降级。

## 配置

```yaml
- insert:
    - id: sql
      name: '@qeggs-dev/dsh-sql'
      config:
        maxRows: 200
        maxBytes: 262144
        maxTables: 40
        maxFileRows: 100000
        busyTimeoutMs: 5000
        connectTimeoutMs: 10000
        allowOutsideWorkspace: false
        # MySQL 8 caching_sha2_password
        mysqlAllowPublicKeyRetrieval: false
        mysqlSsl: false
        mysqlSslRejectUnauthorized: true
```

这些常量都可以在 **Settings → SQL 白名单 → 运行参数** 里修改并即时生效；上面的 cordis 配置只是初始默认值。

## 沙箱与安全

- SQLite 路径按会话工作目录解析，拒绝 scheme URI、`file:`、NTFS 数据流和越界路径；`allowOutsideWorkspace` 是显式逃生口。
- 每个 SQLite 连接带 authorizer：拒绝 `ATTACH`（含 `VACUUM INTO`）、危险 PRAGMA 和读文件函数；只读实例还会在连接级拒绝写入。
- `sql_query` 在自由模式下允许写操作，但仍受 SQLite authorizer 的上述约束。
- MySQL / PostgreSQL 连接串只接受 `http(s)` 之外的数据库 URL 形式；密码走凭据服务。

## 安装

```powershell
dsh plugin install github:qeggs-dev/dsh-sql
# 或本地开发
dsh plugin install link:D:/path/to/dsh-sql
```

要求 Host 为 Node 24+（SQLite 依赖内置 `node:sqlite`）。MySQL / PostgreSQL 驱动已随包 vendor（`mysql2`、`pg`），无需额外安装。

## 测试

```powershell
node --test-isolation=none --test tests/lifecycle.test.mjs tests/query.test.mjs tests/drivers.test.mjs tests/triggers.test.mjs tests/activity.test.mjs tests/transaction.test.mjs tests/table.test.mjs tests/routine.test.mjs tests/enhancements.test.mjs tests/access-routes.test.mjs tests/client-render.test.mjs tests/toolview.test.mjs tests/disconnect.test.mjs
```

自动化测试不启动真实 MySQL / PostgreSQL：SQLite 走完整端到端，MySQL/PG 的 SQL 生成、schema、explain、dump 用纯函数与 mock 连接覆盖；真实容器验收由开发者在本地手工执行（本仓库开发时用 Docker MySQL 8.0 / PostgreSQL 16 做过）。完整的实机验收清单与 0.4.0-alpha.1 实测记录见 [docs/verification.md](docs/verification.md)。

## 目录

- `index.js`：插件入口、scope、实例管理器
- `client.js`：设置页（常规 / 白名单）与 13 个工具的 ToolView
- `lib/settings-store.js`、`lib/access-routes.js`：运行参数 JSON 存储与设置页 Host 路由
- `lib/access.js`：身份 hash、审批、白名单、密码
- `lib/instances.js`：实例注册表
- `lib/tools.js`：核心工具与注册接线（lifespan/access/status/query/exec/schema/script/admin/trigger）
- `lib/tool-kit.js`：description 校验、文本渲染、注册包装
- `lib/triggers.js`、`lib/ddl.js`、`lib/routines.js`、`lib/transaction.js`：各工具的纯逻辑
- `lib/tool-*.js`：sql_activity / sql_transaction / sql_table / sql_routine 的注册
- `lib/drivers/`：sqlite / mysql / postgresql
- `vendor/`：mysql2 与 pg 及其依赖

MIT © 2026 Qeggs
