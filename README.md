# @qeggs-dev/dsh-sqlite

为 Agent 提供 SQLite 工具，所有数据库文件被限制在**会话工作区沙箱**内。

## 工具

| 工具 | 用途 |
|---|---|
| `sqlite_status` | 列出配置的库：路径、是否存在、大小、表/视图/索引/触发器数量、journal_mode、SQLite 版本 |
| `sqlite_query` | 执行**一条**查询（SELECT / WITH / EXPLAIN / PRAGMA），返回列名与行（JSON），受行数与字节上限约束 |
| `sqlite_exec` | 执行写语句或脚本（DDL / DML / PRAGMA / 多条语句），返回 `changes` 与 `lastInsertRowid`；出错回滚未提交事务 |
| `sqlite_schema` | 读取结构：表与视图、列（类型/非空/默认值/主键）、外键、索引、触发器 |
| `sqlite_admin` | `vacuum` / `analyze` / `optimize` / `integrity_check` / `quick_check` / `foreign_key_check` / `wal_checkpoint` / `backup` |
| `sqlite_script` | 文件级操作：`apply` 应用 .sql 脚本（schema / 迁移 / dump）、`dump` 导出 .sql、`export` 查询结果写 CSV/JSON、`import` JSON 数组写入表 |
| `sqlite_lifespan_control` | `op: "create"` 新建并打开（`path`）；`op: "open"` 打开**已存在**的库（`path`）；`op: "close"` 按资源 ID 关闭 |

所有工具都**要求** **`description`**（schema 里 `required`，运行时缺失或空白直接报错）：一行说明「哪个文件 + 为什么」，例如 `MEMORY.db - 添加 reason 列`。它会被 UI 的调用行直接显示——客户端 `dsh-client-ui-tool` 的 `toolRowModel` 对未知工具优先读 `description`（否则退回第一个字符串参数，**不读 `presentCall`**），所以这一行能同时看到文件名与原因；结果末尾也会回显 `reason: …`。上限 500 字符，非字符串直接拒绝；没有别名参数，`reason` 已不再被接受。

`database` 参数取配置里的库名，省略时用 `defaultDatabase`。每个工具也可以改用 `path` 直接指定一个数据库文件（相对会话目录或绝对路径），不必先写进配置：

```jsonc
{ "sql": "SELECT * FROM user", "path": "project/data/app.db" }
```

`database` 与 `path` 二选一。相对路径的基准是**调用方 Session 的工作目录**（`agent.session.header.cwd`），所以同一份配置在不同工作区里指向各自的文件。

**输出语言**：工具描述与返回文本一律英文（模型可能只支持英文），数据库里的值原样输出，中文数据不会被翻译或转义。

**参数化**：`sqlite_query` 与 `sqlite_exec` 都接受 `params`，绑定到 SQLite 预编译语句，不做字符串拼接：

```jsonc
// 位置参数：数组 → ?
{ "sql": "SELECT * FROM user WHERE id = ? AND name = ?", "params": [7, "alice"] }
// 命名参数：对象 → :name / @name / $name（裸名也可）
{ "sql": "INSERT INTO user (name) VALUES (:name)", "params": { "name": "bob" } }
```

带 `params` 时只能执行**一条**语句（多语句脚本请见上一条）；未提供的占位符按 SQLite 语义绑定为 NULL。`sqlite_exec` 的 `RETURNING` 也会返回行。

**注意**：`VACUUM` 不能通过 `sqlite_exec` 执行（SQLite 内部把它实现成一次 ATTACH，被授权器拦下），请用 `sqlite_admin` 的 `vacuum`。

## 配置

```yaml
- insert:
    - id: sqlite
      name: '@qeggs-dev/dsh-sqlite'
      config:
        databases:
          main: sqlite/agent.db        # 相对工作区；也可写绝对路径
          logs:
            path: sqlite/logs.db
            readOnly: true
        defaultDatabase: main
        maxRows: 200
        maxBytes: 262144
        maxTables: 40
        busyTimeoutMs: 5000
        createIfMissing: true
        readOnly: false
        allowOutsideWorkspace: false
```

| 键 | 默认 | 说明 |
|---|---|---|
| `databases` | `{ main: 'sqlite/agent.db' }` | 库名 → 路径，或 `{ path, readOnly }`；名字只允许字母、数字、`_`、`-` |
| `defaultDatabase` | `main` | 省略 `database` 参数时使用的库 |
| `maxRows` / `maxBytes` | 200 / 256 KiB | 单次结果预算，超出即截断并标记 `truncated` |
| `maxTables` | 40 | `sqlite_schema` 单次列出的对象上限 |
| `busyTimeoutMs` | 5000 | SQLite busy timeout，避免锁等待挂死 |
| `createIfMissing` | true | 首次使用时创建文件（及其目录）；`false` 时缺失即报错 |
| `readOnly` | false | 全局默认只读（库条目可单独覆盖） |
| `allowOutsideWorkspace` | false | 逃生舱：允许工作区外的数据库路径；默认关闭 |

路径规则：相对路径按**调用方 Session 的工作目录**解析（回落到沙箱配置的 workspaceRoot）；绝对路径必须落在会话目录（或沙箱附加可写根）内，并用最深的已存在祖先做 realpath 校验，防止符号链接/目录联接逃逸。`:memory:` 始终允许，且**按 Session 隔离**。含 `:` 的相对路径一律拒绝（既挡 `file:` URI，也挡 Windows 的 NTFS 备用数据流 `base.txt:hidden.db`）。

## 文件级操作（sqlite_script）

所有文件路径同样受沙箱约束（相对会话目录或绝对路径，`:memory:` 不行），读文件上限 8 MiB、写文件上限 32 MiB：

```jsonc
// 应用 schema / 迁移 / 之前 dump 出来的 .sql（默认单事务，脚本自管事务时不包裹）
{ "op": "apply",  "file": "db/schema.sql", "path": "data/app.db" }

// 导出结构 / 数据 / 两者；include 默认 schema
{ "op": "dump",   "path": "data/app.db", "file": "backup/app.sql", "include": "all" }

// 查询结果写 CSV 或 JSON（格式默认按扩展名，.json → json，其它 → csv）
{ "op": "export", "path": "data/app.db", "file": "out/users.csv",
  "sql": "SELECT id, name FROM user ORDER BY id", "maxRows": 50000 }

// JSON 数组按对象键插入已存在的表（一个事务；遇错整段回滚）
{ "op": "import", "path": "data/app.db", "file": "in/users.json", "table": "user" }
```

- `apply` 与 `sqlite_exec` 用同一套规则：`ATTACH` / `VACUUM INTO` / `writable_schema` / `PRAGMA foreign_keys=` 等一律拒绝。
- `dump` 生成的文件头带 `PRAGMA defer_foreign_keys=ON` + `BEGIN`，所以可以原样 `apply` 到新库（外键检查推迟到提交）；虚拟表不导出数据行。
- `export` 的 BLOB 在 CSV 里写 base64、在 JSON 里写 `{ "$blob", "$bytes", "$truncated" }`；重复列名按 `a`/`a_2` 处理。
- `import` 支持嵌套值（对象/数组按 JSON 文本写入）、布尔转 0/1；行数上限默认 100000，可用 `maxRows` 调整。
- `foreign_key_check` 是新增的 `sqlite_admin` 操作：无违规时 `ok: true`，有违规时返回 `table / rowid / parent / fkid`。

## 语义约定

- **`sqlite_query` 是只读的**：写语句（INSERT/UPDATE/DELETE/DDL/BEGIN/VACUUM/ATTACH…）在打开库之前就被拒绝，PRAGMA 赋值也算写；连接上另有 authorizer 作为第二道闸。读查询不会创建数据库文件（文件不存在直接报错）。
- **`sqlite_exec` 的事务边界**：多语句脚本默认包在一个事务里，中途失败整段回滚；脚本自己写了 `BEGIN/COMMIT/ROLLBACK/SAVEPOINT` 时不加包裹，失败会注明「已提交的部分可能保留」。**跨调用不保留事务**：脚本若留下未提交事务，插件回滚它并回 `closedOpenTransaction: true`，避免后续调用静默加入看不见的事务。
- **`changes` 只算本次调用**（`total_changes` 前后差）；`connectionChanges` 是该连接的累计值，**含触发器与已回滚的行**，不要用它判断「本次影响了几行」。非 DML（DDL/BEGIN/PRAGMA）的 `changes` 为 0，且不返回 `lastInsertRowid`；`INSERT … RETURNING` 的 `changes` 是真实插入行数。
- `PRAGMA foreign_keys` 固定为 ON，调用方不能改（连接级状态会泄漏到后续调用）。
- 重复列名会改名为 `a`、`a_2`、`A`，不会静默覆盖。
- 单行超过 `maxBytes` 时直接报错（提示收窄列），不返回一个空结果集。

## 沙箱边界

插件运行在 Host 主进程里，文件权限等于当前用户，因此限制由插件自己执行：

1. **路径策略**：只接受沙箱根内的数据库文件（见上）。
2. **SQL 授权器**：每条连接安装 `setAuthorizer`，拒绝
   - `ATTACH`（同时拦下 `VACUUM INTO`，SQLite 会把它当作 attach 授权），
   - `PRAGMA writable_schema` / `temp_store_directory` / `data_store_directory` / `load_extension`，
   - `load_extension()`、`readfile()`、`writefile()` 等文件函数；
   并调用 `enableDefensive(true)`、`enableLoadExtension(false)`。读工具调用期间还会额外拒绝全部写动作（INSERT/UPDATE/DELETE/DDL/事务等）。
3. **备份**：`backup` 用 `serialize()` 取快照，由 JS 写入校验过的目标路径，不让 SQL 自己写文件；**目标等于源库或任何已打开的库时直接拒绝**（否则会覆盖正在使用的文件、缓存连接失配并丢数据），且 target 在打开源库之前就校验，避免坏 target 顺手创建一个空库。

这些限制**不是**用户权限边界：配置里显式写 `allowOutsideWorkspace: true` 时插件会接受工作区外的路径。

## 与 backend-resource 集成

profile 里装了 [`@qeggs-dev/dsh-backend-resource`](https://github.com/qeggs-dev/dsh-backend-resource)（`install_bundle github:qeggs-dev/dsh-backend-resource`）时，插件打开并缓存的每条连接都会登记成一个后台资源（`kind: 'sqlite'`，`label` 形如 `main · sqlite/agent.db` 或 `:memory:`，`detail` 为 `file` / `in-memory`，`sessionId` 为调用方 Session，`valueType` 为 `DatabaseSync`）：

- 可在 Web UI 的资源列表里直接关闭它——取消回调会 `close()` 连接并把它从连接缓存里移除，下次调用重新打开；
- `sqlite_lifespan_control` 的 `open` 返回的就是这个资源 ID，`close` 走同一个取消回调，所以工具关闭与面板关闭效果一致；
- 插件卸载时先关连接、再 `release()` 句柄，不会二次调用取消回调；
- 没装该插件时完全降级：连接仍由插件自己的缓存管理，`open` 返回本地 ID（`sqlite-local-N`），`close` 照常可用。

## 生命周期控制

```jsonc
{ "op": "create", "path": "data/new.db" }          // → id: "sqlite-1"（新建并打开）
{ "op": "open",   "path": "data/new.db" }          // → 同一个 id（已打开）
{ "op": "open",   "path": ":memory:" }             // → id: "sqlite-2"
{ "op": "close",  "id": "sqlite-2" }               // → status: "cancelled"
```

- `create` 要求文件**不存在**：父目录会一并创建，已存在则报错并提示改用 `open`；显式 create 不受 `createIfMissing: false` 限制。
- `open` 要求文件**已存在**：不存在时报错并提示改用 `create`，不会顺手建库。
- 重复 `open` 同一路径返回**同一个 ID**，并带 `alreadyOpen: true`。
- `sqlite_status` 会为已打开的库显示 `open as <id>`，可以据此关闭。
- 关闭只释放连接，不改文件；之后的工具调用会按需重新打开（是否顺带建库仍由 `createIfMissing` 决定）。

## 性能与阻塞

SQLite 是**同步 API**，执行期间会阻塞 Host 的事件循环（所有会话共用一个进程）。用 `time_perf` 实测（20 核 / 进程 RSS 约 350 MB）：

| 操作 | 事件循环最大阻塞 | 备注 |
|---|---|---|
| 20 万行 INSERT（递归 CTE 一次写入） | ~120 ms | RSS 299 → 314 MB |
| 20 万行 ORDER BY 取前 200 行 | ~73 ms | p99 55 ms |
| 100 万行 INSERT | **~593 ms** | RSS 350 → 384 MB |

结论：读路径用 `iterate()` + `maxRows` 提前停止，代价可控；**大写入会整段阻塞 Host**，批量导入应分批（每批几万行）而不是一次百万行。`sqlite_exec` 的单条语句没有超时中断能力（`node:sqlite` 未暴露中断接口），这是当前设计的已知边界。

## 设计约束

- 连接按**解析后的绝对路径**缓存，`:memory:` 按 Session 缓存；插件卸载时全部 `close()`。
- `sqlite_query` 只接受单条语句（分号扫描识别引号/注释内的分号，纯注释算空）；多条脚本给 `sqlite_exec`。
- 工具同步执行；`sqlite_query` 用 `iterate()` 提前停止，避免把整表读进内存。
- `sqlite_schema` 用 `pragma_table_xinfo`，生成列（GENERATED）与虚拟表的隐藏列会带 `generated`/`hidden` 标记列出。
- 二进制值（BLOB）编码为 `{ "$blob": "<base64 前缀>", "$bytes": n, "$truncated": bool }`。
- 大整数（> 2^53）以字符串返回，避免 JSON 精度丢失。
- `statements` 是分号切分的段数，触发器体内的分号会让它偏大（只用于粗略提示）。

## 测试

```bash
node --test "tests/*.test.mjs"
```

测试使用 `:memory:` 与临时目录，不需要 DSH 运行时（有 `node:sqlite` 的 Node 即可）。

## 依赖清单

插件**没有任何 npm 依赖**（`package.json` 里没有 `dependencies` / `peerDependencies` / `engines`，也没有 install script、原生模块或构建步骤）。它依赖的是运行时自带的能力：

| 依赖 | 类型 | 用途 | 缺失时 |
|---|---|---|---|
| `node:sqlite` | Node 内置 | `DatabaseSync` / `StatementSync`，用到 `setAuthorizer`、`serialize`、`isTransaction`、`setReturnArrays`、`setReadBigInts`、`enableDefensive` | 首次打开库时报错；插件仍会加载 |
| `tools` 服务 | Host，**必需**（`inject`） | 注册 6 个工具 | 插件不激活 |
| `sandboxPolicy` | Host，可选 | 取 `workspaceRoot` 作为兜底根、`additionalWritableRoots` | 退回 `workingDirectory.defaultDirectory`，再退回 `process.cwd()` |
| `workingDirectory` | Host，可选 | `defaultDirectory` 兜底 | 退回 `process.cwd()` |
| `backendResources` | Host，可选（来自 [`@qeggs-dev/dsh-backend-resource`](https://github.com/qeggs-dev/dsh-backend-resource)，公开） | 连接登记为可关闭资源、按 ID 关闭 | 完全降级：连接只由插件缓存管理，`open` 返回本地 ID `sqlite-local-N` |

版本说明：实际用到 `setAuthorizer` / `isTransaction` 等较新 API，**本机 Node 24.21 与桌面版自带运行时实测可用**；更低版本（含 22.x）未验证，不要假定 22.5 就够。

安装：`plugin_manager → install_bundle → github:qeggs-dev/dsh-sqlite`；发布前也可以把 checkout 目录或 `dist/` 里的 `.tgz` 交给 `install_bundle`。行 id 固定为 `sqlite`。
