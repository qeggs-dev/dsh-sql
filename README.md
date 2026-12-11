# dsh-sql

给 Agent 用的通用 SQL 客户端：一个插件同时支持 **SQLite / MySQL / PostgreSQL**，所有访问都限定在已打开的实例上。

## 工具

| 工具 | 作用 |
| --- | --- |
| `sql_lifespan_control` | 打开 / 创建 / 关闭实例，按驱动类型填写不同参数 |
| `sql_access` | 管理白名单：`remember` 把已打开实例的 hash 落盘，下次免审批；`list` / `forget` |
| `sql_status` | 列出已打开实例、白名单和结果上限；不会隐式打开任何连接 |
| `sql_query` | 单条只读查询，拒绝写语句与 PRAGMA 赋值 |
| `sql_exec` | 写入 / DDL / 多语句脚本，未自行管理事务时自动包一层事务 |
| `sql_schema` | 表 / 视图的列、外键、索引、触发器 |
| `sql_trigger` | 触发器列表 / 创建 / 删除 / 启用停用（PostgreSQL） |
| `sql_script` | `apply` / `dump` / `export` / `import` |
| `sql_admin` | 维护操作，按驱动能力裁剪 |

每个工具都必填 `description`（一行，说明实例与本次目的），会显示在会话行并在结果里回显。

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

默认访问文件：`$DSH_HOME/plugin-data/dsh-sql/access.json`（没有 `DSH_HOME` 时退回工作区 `.dsh-sql-access.json`）。`forget` 按 hash 删除。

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

## 触发器

`sql_trigger` 的 `op`：

- `list`：按表（可选）列出名称、表、时机、事件、body/definition；
- `create`：`name`、`table`、`timing`（before/after/instead_of）、`events`（insert/update/delete）必填；SQLite/MySQL 用 `body`，PostgreSQL 用已有的 `function`；
- `drop`：SQLite/MySQL 只需 `name`，PostgreSQL 还要 `table`；
- `enable` / `disable`：仅 PostgreSQL（`ALTER TABLE ... ENABLE/DISABLE TRIGGER`）。

标识符只接受简单名字（或 `schema.name`），DDL 由插件拼接并加引号，不接受整段裸 SQL。

MySQL 开启 binary log 时，非 SUPER 账号创建触发器需要服务器设置 `log_bin_trust_function_creators = 1`；这是服务端权限/配置，不是插件绕过。

## 各驱动能力

| 能力 | SQLite | MySQL | PostgreSQL |
| --- | --- | --- | --- |
| 查询 / 执行 / schema | ✅ | ✅ | ✅ |
| `sql_script` apply / export / import | ✅ | ✅ | ✅ |
| `sql_script` dump | ✅ | — | — |
| vacuum | ✅ | — | ✅ |
| analyze / optimize | ✅ | ✅ | ✅ |
| integrity_check | ✅ | ✅（CHECK TABLE） | — |
| 触发器 list / create / drop | ✅ | ✅ | ✅ |
| 触发器 enable / disable | — | — | ✅ |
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
```

## 沙箱与安全

- SQLite 路径按会话工作目录解析，拒绝 scheme URI、`file:`、NTFS 数据流和越界路径；`allowOutsideWorkspace` 是显式逃生口。
- 每个 SQLite 连接带 authorizer：拒绝 `ATTACH`（含 `VACUUM INTO`）、危险 PRAGMA 和读文件函数；只读实例还会在连接级拒绝写入。
- `sql_query` 先按语句分类拒绝写操作，再在 SQLite 层加一层只读 authorizer。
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
node --test-isolation=none --test tests/lifecycle.test.mjs tests/query.test.mjs tests/drivers.test.mjs
```

真实 MySQL / PostgreSQL 未在测试里启动；驱动层用连接失败路径与 SQL 改写单测覆盖，SQLite 走完整端到端。

## 目录

- `index.js`：插件入口、scope、实例管理器
- `lib/access.js`：身份 hash、审批、白名单、密码
- `lib/instances.js`：实例注册表
- `lib/tools.js`：8 个工具
- `lib/drivers/`：sqlite / mysql / postgresql
- `vendor/`：mysql2 与 pg 及其依赖

MIT © 2026 Qeggs
