# 05　入口、安全、部署与工程体系

基线：`demo@c53d311`。返回[总报告](../demo-full-review-2026-12-26.md)。

## 范围与方法

- 通读：`server/src/index.ts`、`secure.ts`、`sessions.ts`、`oidc.ts`、`types.ts`、`limits.ts`、`requestLimit.ts`、`legacyTokens.ts`、`demoProbe.ts`、`originCheck.ts`、`i18n.ts`、`wrangler.jsonc`、`public/_headers`、`public/sw.js`、`selfhost/` 全部文件、`package.json`、`vite.config.ts`、`tsconfig.json`、`scripts/ci-checks.sh`、`release-head.sh`、`demo/build.mjs`、`demo/publish.sh`、`server.yml`、`demo.yml`、`server-group.yml`、`selfhost.yml`、`branch-policy.yml`、`docs/ci.md`、`docs/demo-release.md`。抽样：`agent.ts` 的鉴权入口、组织转发和上传段，`ci-scope.mjs`，`ci-coverage.test.ts`，`upgrade.mjs`，其余工作流的 `uses`/`permissions`，`unified-deployment.md` 的生产切换段，`Package.swift` 开头，`i18n/en.ts` 的词条检索。
- 背景：`docs/full-code-review.md` 只读了开头、R01–R11 表和第 04/12/13 节；`docs/product-review.md` 只读了第 100–135 行；`docs/ssot-code-review.md`、`docs/code-review-checklist.md` 和 `docs/architecture/README.md` 没有细读，所以「是否旧问题」一栏可能有漏标。
- 运行：`npx tsx --test test/limits.test.ts test/legacy-tokens.test.ts`（14 通过）；两个临时探针脚本（在 scratchpad，未入库）复现 E1、E2、E5、E6；直接调用 `selfhost/check.mjs` 的 `checkEnv` 复现 E5。没有跑 docker、部署、联网 audit，也没有生成 `dist`。

## 总体评价

- **功能与安全**：入口层基础扎实。OIDC 的 state、nonce、PKCE 都做了，App 登录强制 `prompt=login`，跳转码有登录 CSRF 确认页，Cookie 写操作要自定义头加 Origin 校验，令牌只存哈希，私有化启动器挡掉 `/cdn-cgi` 和 `MF-*`，用户文件下载带 `CSP: sandbox`。`src` 里没有 `request.cf` 和只能云端运行的服务。主要缺口在凭据生命周期：固定令牌吊销不彻底、`sub` 归一化碰撞、主密钥轮换没有闭环；另外未登录接口缺请求体上限。
- **性能**：静态资源按库分包、长缓存，首屏有 `check-first-paint` 门槛，私有化有 200 人压测记录和 `performance.yml`。私有化是单个 workerd 进程（README 自述主要用一个核），不能水平扩展，也没有高可用。本次没有构建 `dist`，包体积和冷启动没有实测。
- **运维易用性**：`check.mjs` 预检、对外地址 proof 验证、`backup.sh`/`restore.sh` 的原子切换和回滚、升级前自动快照都比常见自托管项目细致。短板是 Docker 路径没有自动备份、`TRUST_PROXY` 和密钥轮换没有文档、健康检查很浅、没有指标和告警。
- **整洁**：`index.ts` 526 行，是一条 `if` 链加内联 HTML，目前还能读；DO 侧对转发头重新构造，没有透传客户端头，这点做得好。CI 的选组、复用和 `ci-coverage` 防漏跑设计精巧，但规则复杂；测试目录 344 个文件平铺，部分按评审轮次命名。
- **典型场景**：五个场景里「云端迁私有化」走不通，「轮换密钥」和「升级中途失败」只能部分走通，「正式发布和回滚」靠人工清单，「新开发者上手」基本顺畅。
- **行业差距**：集中在供应链（Actions 没有固定 SHA、没有 SBOM 和依赖扫描）、数据库迁移版本化、渐进发布和自动回滚、SLO 与告警、备份异地和加密。

## 发现

| # | 级别 | 角度 | 位置 | 问题与触发条件 | 影响 | 建议 | 证据 | 旧问题 |
|---|---|---|---|---|---|---|---|---|
| E1 | P1 | 安全 | `server/src/sessions.ts:204-207`；`agent.ts:1768-1776`；`index.ts:289-291` | 固定令牌登录（`sid="legacy"`，私有化默认方式）可以调 `POST /api/handoff`，再访问 `/auth/handoff` 兑换。`redeemHandoff` 对 `parent==="legacy"` 直接 `create("web", …, null)`，签发一个真正的会话 `owner~UUID~secret`。之后管理员从 `AUTH_TOKENS` 删除或更换这个令牌，该会话仍然有效（只受 90 天闲置限制，持续使用就不过期），而且可以当 Bearer 用。 | 泄露的固定令牌被轮换后，攻击者预先换出的会话还能继续访问全部数据。管理员侧看不到，也没有批量吊销入口。 | 固定令牌换出的会话记下来源令牌的摘要，校验时确认摘要仍在 `AUTH_TOKENS`/`AUTH_TOKEN_DIGESTS` 里；或者 legacy 不签发持久会话，沿用 12 小时密封 Cookie。另外提供按用户清空会话的运维入口。 | Sessions 层已跑探针复现（签发后 `verify` 为 true）；Worker 接受该令牌是静态阅读 | 否 |
| E2 | P3（复核后由 P1 下调） | 安全 | `server/src/oidc.ts:137-138` | `sub` 不超过 61 字符时，只把非 `[A-Za-z0-9_.-]` 的字符换成 `_`，不加摘要。探针结果：`alice+ops@corp.com` 和 `alice_ops@corp.com` 都得到 `lt-alice_ops_corp.com`；`auth0\|123` 和 `auth0_123` 都得到 `lt-auth0_123`。 | 当 IdP 的 `sub` 是邮箱或用户名（Authentik、Keycloak 可以这样配）或带连接前缀时，不同的人会落到同一个用户 DO，等于接管账号。 | 新账号改用「前缀 + sha256(sub) 截断」。存量账号在 DO 里保存原始 `sub`，登录时比对，不一致就拒绝。 | 已跑探针复现 | 是。`product-review` §5 记为 P3 推断；SEC-07 只修了超过 61 字符的截断，`enterprise-p1-fixes.test.ts:220` 明确保留了短 `sub` 的行为<br>**汇总复核**：`agent.ts:1603-1606` 的 `saveProfile` 会保存并比对原始 `sub`，不一致时返回 403「登录身份不匹配」。所以碰撞的实际后果是后来者永久登不上且原因不明，不是接管先到者的账号。 |
| E3 | P1 | 场景 | `server/selfhost/README.md:262` | 文档写明「目前不提供云端到私有化的数据迁移，私有化部署从空数据开始」。`agent.ts` 和 `notes/http.ts` 里也没有搜到整库导出或导入的路由。 | 「先云端试用，再私有化，不改代码」的核心承诺只对代码成立，对话、记忆、笔记、附件带不走。 | 做按用户或组织的导出包（DO SQLite 加 R2 前缀）和私有化端的导入，或者给一个离线迁移工具，并处理 `userId` 的映射。 | 静态阅读 | 是。`product-review` §4，仍未解决 |
| E4 | P2 | 安全/性能 | `server/src/index.ts:439`、`:454`；`limits.ts:77-81`；`agent.ts:2089`、`:2102`；`selfhost/server.mjs:149-174` | `/auth/redeem` 用 `req.json()`、`/auth/handoff` 用 `req.formData()` 读整个请求体，没有上限；同文件的 `/api/link/read` 却用了 64 KB 的 `limitedBody`。入口的 `tooLarge` 只看 `Content-Length`，分块传输不带这个头就直接放行。登录后的 `/speech/transcribe` 和 `/attachments` 同样是 `arrayBuffer()`。私有化启动器不设体积上限。 | 未登录就能让 Worker 解析 110 MiB 以内（分块时不限）的 JSON。私有化是单个 workerd 进程，内存被打满会影响所有人。 | 入口统一用 `limitedBody`，`/auth/*` 给 8–64 KB；流式请求按累计字节截断；`server.mjs` 对没有 `Content-Length` 的请求计数并限流。 | 静态阅读 | 部分是。`product-review` §3 修了 `PUT /blobs/att`，这几处仍在 |
| E5 | P2 | 易用/正确性 | `server/selfhost/ardelva.env.example:142-143`；`legacyTokens.ts:7-12`；`selfhost/check.mjs:101` | 示例写的是「令牌的 SHA-256 十六进制」，代码实际比对的是 base64url 摘要。探针结果：十六进制摘要返回 null，base64url 返回用户 ID。另外 `checkEnv` 不认 `AUTH_TOKEN_DIGESTS`，只配摘要时直接报「至少配置一种登录方式」，容器入口和 `install.sh` 都会退出。 | 照文档配置「更安全的摘要写法」，结果是登不上或起不来。 | 文档改成 base64url 并给出生成命令；`checkEnv` 校验摘要格式，并把它算作一种登录方式。 | 已跑探针和 `checkEnv` 复现 | 整改引入的回归。`product-review` §5 要求补进 env 示例，补的时候写错了 |
| E6 | P2 | 安全/场景 | `server/src/secure.ts:70-74`、`:88`；`selfhost/check.mjs:67-68`；`README.md:115`、`:235` | 1. 提交 46fd05f 起 `MASTER_KEY` 按逗号拆成轮换链，但 README、env 示例、`check.mjs` 都还写「切勿更换」，没有任何轮换步骤。2. 没有重新加密的任务，旧密文一直依赖旧密钥，旧密钥永远退不了役。3. 旧值本身含逗号的部署，旧格式 `g:` 密文解不开：旧版用整串做 SHA-256，现在按片段派生。探针结果：`open` 返回空串。4. 解密失败返回空串而不报错。 | 管理员轮换主密钥这件事没有路可走。个别存量部署升级后，保存的 API Key 会静默失效。 | 写清轮换手册（`新,旧`，再跑重封，再去掉旧值）；提供重封的管理命令；legacy 解密额外尝试整串；解密失败抛可识别的错误。 | 已跑探针复现第 3 点，其余静态阅读 | 第 3 点是 SEC-12/13 整改的回归。只有主密钥含逗号时触发，`openssl rand -base64` 生成的值不会含逗号 |
| E7 | P2 | 运维 | `server/selfhost/backup.sh:24-30`；`README.md:77`；`compose.yaml` | Docker 部署没有任何备份自动化，文档只有「停掉后打包」。`backup.sh` 只认 systemd：在没有 `systemctl` 的环境里 `is-active` 判断为假，脚本直接热拷贝正在写入的 SQLite 和 WAL，`tar -tzf` 校验照样通过。备份放在同一块盘的 `DATA_DIR/backups`，没有加密，和 `MASTER_KEY` 在同一个包里。 | Docker 用户默认没有备份；误用脚本会得到可能不一致的快照。 | 提供 compose 版备份（`docker compose stop`，快照，再启动），或者做成 sidecar；脚本在不是 systemd 时明确失败；文档补异地备份和 age/gpg 加密，以及恢复演练。 | 静态阅读 | 「密钥和密文同包」是旧问题（`product-review` §5），其余是新的 |
| E8 | P2 | 运维/最佳实践 | `server/src/schema.ts:1-7`；`sessions.ts:39-54`；`index.ts:36-47`；`selfhost/install.sh:161-169`、`:236-241`；`org/knowledgeIndex.ts:305` | 表结构靠 `CREATE IF NOT EXISTS` 加 `addMissingColumns`，没有版本号，也没有迁移记录。迁移在每个 DO 被唤醒时才跑。升级后的健康检查只请求 `/api/health`，这个接口不碰任何 DO 或 R2。回滚只恢复 unit 文件。至少有一处破坏性迁移（`DROP COLUMN nonce`）。 | 某个用户或组织的 DO 迁移失败时，升级脚本仍然报成功，问题要到那个用户访问时才暴露。回退到旧版本能不能读新结构，没有机制保证。 | 每个 DO 记录 `schema_version`，迁移按版本走并包在事务里；给一个深度健康检查（探测 Directory 和一个金丝雀 User DO 的读写，再探测 R2）；升级后批量唤醒并汇总迁移结果；破坏性迁移分两个版本做。 | 静态阅读 | 否 |
| E9 | P2 | 安全/运维 | `server/selfhost/install.sh:224-233`；`public/_headers`；`server.mjs:157-161` | 每次安装或升级都用 `cat >` 覆盖 `/etc/caddy/Caddyfile`，客户自己加的站点、限流、日志配置会丢，脚本也不备份。在 `server/src`、`selfhost`、`public`、`website/_headers` 里都搜不到 HSTS。 | 升级会悄悄抹掉反向代理的定制；首次访问存在被降级到 HTTP 的窗口。 | 改写到 `/etc/caddy/conf.d/ardelva.caddy` 再 `import`，或者文件已存在且内容不同时不覆盖；模板加 `Strict-Transport-Security`；云端在 `_headers` 或 Worker 里加。 | 静态阅读 | `full-code-review` 04-5 记过「响应头待核验」，属于部分相关 |
| E10 | P2 | 性能/最佳实践 | `server/selfhost/runtime.mjs:5-12`；`server/package.json:69`、`:76`；`server.mjs:86-95`；`README.md:134` | 私有化的生产运行时是 `wrangler dev`（开沙盒时）或 Miniflare `5.20261201.0-beta` 加 `unstable_*` API。所有用户、组织的 DO 都在一个 workerd 进程里。 | 生产环境依赖开发工具和 beta 版本，升级这两个包的风险高；不能多实例，没有高可用；进程崩溃时全员中断，由启动器重启。 | 文档里明确写出容量和可用性边界；固定并回归测试运行时版本（升级组已有，可以扩展）；中期评估直接生成 workerd 配置；`restarts` 计数在稳定运行一段时间后清零（`server.mjs:57`、`:106-107` 现在只增不减）。 | 静态阅读 | 否 |
| E11 | P2 | 测试体系 | `.github/workflows/selfhost.yml:6-7`、`:38-39`；`scripts/ci-checks.sh:21-42` | 镜像、`docker-entrypoint.sh` 和真实 Docker 沙盒的端到端测试只能手动触发。`install.sh`（259 行，以 root 运行，包含升级和回滚逻辑）在所有工作流里只做 `bash -n` 语法检查。夜间任务也不跑 selfhost。 | 给客户交付的那条路径（安装、升级、回滚、容器入口）可能长期没人发现已经坏了。 | 把 selfhost 工作流加进夜间任务和 master 的 PR；用 systemd 容器或虚拟机跑一次 `install.sh` 的安装、再安装（即升级）和失败回滚。 | 静态阅读 | 否 |
| E12 | P2 | 安全 | `server/selfhost/Dockerfile:24-41`（没有 `USER`）；`compose.yaml:18`、`:28`；`install.sh:114`、`:180-192` | 镜像以 root 运行，同时挂 `docker.sock`、用 host 网络。systemd 路径下发布目录归服务用户所有（`chown -R ardelva`），服务可以改写自己的代码；unit 文件没有任何加固项。 | Worker 或启动器被攻破就等于拿到宿主机 root，而且可以持久化。文档只说了「docker 权限等同 root」这一层。 | 镜像改成非 root 用户加 docker 组 GID，或者用 docker-socket-proxy 只放行必要的 API；发布目录归 root、只读；unit 加 `NoNewPrivileges`、`ProtectSystem=strict`、`ReadWritePaths=DATA_DIR`。 | 静态阅读 | 否 |
| E13 | P2 | 安全 | `server/selfhost/docker-entrypoint.sh:33`、`:51`；`install.sh:253-255`；`check.mjs:91-99` | 首次启动把永久有效的 owner 令牌打印到容器日志，`docker logs` 和日志采集会长期保留它。固定令牌没有过期，也没有强度校验（`check.mjs` 只查非空）。 | 能读日志的人就拿到所有者权限；配上 E1，事后轮换也清不干净。 | 令牌写进 `DATA_DIR` 下权限 600 的一次性文件，日志只提示路径；`check.mjs` 要求至少 32 字符的熵；引导首次登录后换成摘要或 OIDC。 | 静态阅读 | 否 |
| E14 | P2 | 供应链 | `.github/workflows/*.yml`；`.github/`（没有 dependabot）；`Dockerfile:9`、`:24`、`:28` | 所有 Actions 按标签引用，包括第三方的 `Swatinem/rust-cache@v2`、`dtolnay/rust-toolchain@stable`、`maxim-lobanov/setup-xcode@v1`、`gradle/actions@v4`。仓库里没有 Dependabot、CodeQL、`npm audit` 门槛和 SBOM。基础镜像没有固定摘要。`diagnose`、`testflight`、`apple`、`android`、`windows`、`logic`、`selfhost` 没有声明 `permissions`。 | 上游标签被篡改时，可以接触到签名和发布凭据。 | 第三方 Action 固定 commit SHA；所有工作流显式声明最小权限；加 Dependabot（npm 和 actions）、`npm audit --omit=dev` 门槛；镜像固定摘要并产出 SBOM。 | 静态阅读 | 否 |
| E15 | P2 | 发布 | `.github/workflows/server.yml:106-138`；`server/package.json:10`；`docs/unified-deployment.md:49-56` | 正式发布是一条 `wrangler deploy`，直接全量。发布后没有冒烟检查（demo 有 `smoke.mjs`），没有渐进放量，也没有自动回滚，全靠人工清单。`apple.yml` 被手动禁用（`docs/demo-release.md` 自述），原生端发布前没有编译证据。 | 坏版本直接影响全部正式用户，发现和回退都靠人。 | 发布后对正式站跑只读冒烟（health 的 revision、登录页、静态资源）；用 `wrangler versions upload` 加按比例放量；失败时自动 `wrangler rollback`，并注明 DO 迁移不可逆；恢复 `apple.yml`。 | 静态阅读 | `apple.yml` 是旧问题 R03，其余是新的 |
| E16 | P2 | 安全/易用 | `server/selfhost/proxy-headers.mjs:12-37`；`ardelva.env.example:137-139`；`limits.ts:39-46`、`:54-65` | 反向代理不在本机时（远端 Nginx 或负载均衡，`HOST=0.0.0.0`），`x-forwarded-for` 被替换成代理的 IP，所有人共用一个每分钟 60 次的桶（登录兑换、分享读取、表单提交）。解法 `TRUST_PROXY=1` 没有任何文档，而且只能设在进程环境里，不是 `ardelva.env`。`limits.ts` 的注释「没有头时不限速」和启动器现在的行为不符。限流只在内存里，每个 isolate 各算各的。 | 正常用户被误限流，或者管理员不知道有这个开关。云端的限流只是近似值。 | 把 `TRUST_PROXY` 写进 README 和 env 示例，并支持可信代理网段；更新注释；云端的关键接口（`/auth/redeem`、分享密码）改用 DO 计数或 Cloudflare 的限流规则。 | 静态阅读，已有单测覆盖头处理 | 限流本身是 `product-review` §2 的整改，这是整改后的残留 |
| E17 | P3 | i18n | `server/src/index.ts:79`、`:126`、`:128`、`:134`、`:148`、`:296-311`、`:316-321`；`i18n/en.ts` | Worker 层的错误不经过 `trError`：「未登录」「跨站请求被拒绝」「登录账号已切换」「未授权：令牌无效」和整个「登录失败」HTML 页都只有中文，服务器和网页的英文词典里都查不到。只有 handoff 确认页内联了英文。 | 英文用户在登录失败或会话失效时看到中文，不符合「三端同一译法」的约定。 | 入口层按 `Accept-Language` 或 `x-ardelva-lang` 调用 `tr`，词条补进 `en.ts`；把 `index.ts` 纳入 `english-text.test.ts`。 | 用 grep 核对过词典 | 否 |
| E18 | P3 | 安全 | `server/src/oidc.ts:33-41`、`:104-128`；`index.ts:57`、`:395`、`:499-517` | 1. discovery 返回的 `issuer` 没有和 `OIDC_ISSUER` 比对。2. 不校验 `iat`、`nbf`，多受众时不校验 `azp`。3. 退出时不调用 `end_session_endpoint`，退出后点登录会被 IdP 无感登回。4. state Cookie 只有一个槽，两个标签页同时登录会互相覆盖。5. `handleAuth` 的 `catch` 把内部异常原文显示在页面上。 | 属于纵深防御缺口；共用电脑上退出不彻底；错误信息泄露上游地址。 | 逐项补齐；异常走 `publicMessage`；state Cookie 用 state 值做后缀。 | 静态阅读 | 否 |
| E19 | P3 | 安全 | `server/src/index.ts:228`、`:255-256`、`:285`、`:432`；`sessions.ts:27`、`:92-119` | 会话令牌不轮换，没有绝对有效期（只有 90 天闲置，滑动续期）。Cookie 的 Max-Age 是 180 天，没有 `__Host-` 前缀。Cookie 和 Bearer 用同一个长期令牌，WebSocket 把它放在查询串里（转发前会剥掉，但可能进到前置代理的访问日志）。 | 令牌泄露后的可用窗口没有上限。 | 加绝对有效期（例如 180 天）和定期轮换；Cookie 改名为 `__Host-ardelva_session`；WebSocket 改用短时一次性票据。 | 静态阅读 | 和 R11 相邻，角度不同 |
| E20 | P3 | 一致性 | `server/selfhost/server.mjs:156-161`；`server/public/_headers`；`index.ts:174` | 私有化启动器会给所有响应补 `nosniff`、`referrer-policy` 和 `frame-ancestors 'none'`。云端只有静态资源经 `_headers` 带这些头，`/api/*` 和 `/auth/*` 的 JSON、HTML 响应不带。 | 云端和私有化的行为不一致，把「补头」这种运行环境逻辑放在启动器里，违背同一份代码的原则。 | 在 Worker 出口统一加，启动器不再兜底。 | 静态阅读 | `full-code-review` 04-5 部分相关 |
| E21 | P3 | 安全 | `server/src/originCheck.ts:14-20`；`index.ts:44-46` | `/api/health?probe=` 不需要登录，也不限速，返回的是 `HMAC(MASTER_KEY，没配时依次退到 AUTH_TOKENS、OIDC_CLIENT_SECRET, nonce)` 的前 16 字节。只配了弱固定令牌、没配主密钥的部署，可以拿这个结果离线猜令牌。 | 影响面窄。私有化强制要求 `MASTER_KEY`，主要是开发环境和非标准部署。 | probe 只在有 `MASTER_KEY` 时启用，并对它限速。 | 静态阅读 | 否 |
| E22 | P3 | 测试体系 | `server/test/`（344 个文件平铺）；`sec-p2-hardening.test.ts`、`review-security-293-298.test.ts` 等 11 个按评审轮次命名的文件 | 测试按「哪一轮评审」而不是按模块归档。`verifyIdToken` 没有任何测试引用，签名、iss、aud、过期这些负向用例是空白。`SecretBox` 的测试散在 `sec-p3-crypto-and-health.test.ts` 和 `campaigns.test.ts` 里。端到端脚本 108 个，和单测 215 个相比，金字塔偏重。 | 找某个模块的回归用例成本高；安全核心函数只靠正向的端到端覆盖。 | 新增 `oidc.test.ts`、`secure.test.ts`、`sessions.test.ts`，把按轮次命名的用例迁回各模块；测试目录按领域分子目录。 | 用 grep 核对过引用 | 否 |
| E23 | P3 | 整洁 | `Ardelva/Resources/WebEmbed`（20 MB）；`ci-checks.sh:13-15`、`:38-40` | 构建产物提交到仓库，每个改网页的 PR 都带压缩后的 JS diff，合并时容易冲突，仓库持续膨胀。CI 有过期检查兜底。 | 评审噪声大，克隆体积大。好处是离线 App 构建不依赖 Node，这是有意的取舍。 | 保持现状也可以接受。可以考虑 Git LFS，或者只在发版分支提交产物，CI 产出 artifact 给 Xcode 用。 | 静态阅读 | 否 |
| E24 | P3 | 整洁/CI | `server/demo/publish.sh:29-45`；`server.yml:57`、`:124`；`server-group.yml:42` | 提交标题里的 `[mrag-check]`、`[mrag-live]`、`[mrag-scale]` 会改变 demo 发布走哪条路径，等于把控制流藏在提交信息里。各 job 的 Node 版本在 22 和 24 之间混用，而发布用的是 22。`secure.ts:94` 在 strict 模式下仍然接受 `p:` 明文（`open("p:plain")` 返回 `plain`）。 | 容易误触发；有「测试环境和发布环境不一致」的隐患。 | 改成 `workflow_dispatch` 的输入项；统一 Node 版本；strict 模式拒绝 `p:`。 | 静态阅读，`p:` 那一条跑过探针 | 否 |

## 典型场景走查

1. **客户从云端试用迁到私有化：走不通（E3）。** 代码和构建产物确实是同一份，`prepare.mjs` 会清空云端的 `vars`，这部分做得好。但数据没有迁移通道，README 自述从空数据开始。另外 OIDC 的 `sub` 换了 IdP 之后 `userId` 会变，只能靠 `USER_ALIASES` 手工映射。Docker 路径下 `PUBLIC_URL` 只在首次启动时写入。
2. **私有化实例升级，迁移中途失败：部分走通。** 好的地方：新版本在新目录构建，预检通过才切换，切换前自动快照，健康检查失败会恢复 unit 文件，CI 有 `upgrade` 组。卡点：迁移没有版本号，而且是按 DO 惰性执行；健康检查不碰数据；失败只回退程序，数据要手工 `restore.sh`（E8）。`install.sh` 本身没有执行级的测试（E11），升级还会覆盖 Caddyfile（E9）。Docker 路径的升级就是 `up -d --build`，没有快照（E7）。
3. **管理员轮换密钥：走不通，或者不彻底。** `MASTER_KEY` 在代码里支持轮换链，但文档和预检都说不要改，也没有重封工具（E6）。固定令牌轮换后，由它换出的会话还活着（E1）。`AUTH_TOKEN_DIGESTS` 照文档配置会失败（E5）。`OIDC_CLIENT_SECRET` 轮换会让进行中的登录 state 失效，可以接受，但没有文档。
4. **demo 到 master 的正式发布和回滚：能走通，但靠人。** 好的地方：分支策略、`release-head.sh` 校验「必须是已合并的 demo 到 master 的 PR，而且是最新提交」、production 环境、并发锁、`check:cloud` 对绑定和迁移的硬校验。卡点：全量发布，没有发布后冒烟，没有自动回滚（E15）；DO 迁移不可逆，只在清单里提醒；原生端的 CI 是停用状态。
5. **新开发者第一次本地跑通并提 PR：基本顺畅。** `npm run dev` 就能在 workerd 里跑起来，不需要 Docker；`AGENTS.md` 的分支约定清楚；CI 按改动选组，一组 2–5 分钟。卡点：`server/` 下没有看到 `.dev.vars` 示例或本地登录的引导（见疑点 6）；改了网页必须记得 `embed:build && core:build`，否则 CI 失败；测试目录平铺，很难知道该跑哪个；选组规则在 `ci-scope.mjs`，新增文件需要去登记。

## 行业最佳实践差距

| 实践 | 现状 | 差距 | 优先级 |
|---|---|---|---|
| OWASP ASVS V3 会话管理 | 令牌只存哈希，有闲置过期，Cookie 是 HttpOnly + Lax | 没有绝对期限和轮换；固定令牌吊销不传递；没有 `__Host-` 前缀（E1、E19） | 高 |
| ASVS V2/V6 凭据与密钥 | AES-GCM + HKDF 分域，支持轮换链 | 没有轮换流程和重封工具；备份里密钥和密文在一起；首次令牌写进日志（E6、E7、E13） | 高 |
| ASVS V13/V14 输入与响应头 | CSP、文件沙箱、SSRF 防护（netguard + DNS guard）做得好 | 没有 HSTS；云端 API 响应不带安全头；未登录接口没有体积上限（E4、E9、E20） | 中 |
| 12-factor | 配置全部走环境变量，构建和运行分离，同一份产物 | 启动器的选项（`TRUST_PROXY`、`SELFHOST_RUNTIME`）和应用配置分在两处；日志是不带结构的 `console`；单进程，不能水平扩展（E10、E16） | 中 |
| 数据库迁移版本化 | 幂等的 `CREATE` 和 `ADD COLUMN`，wrangler 迁移标签有硬校验 | 没有 schema 版本和迁移记录，没有降级策略，按 DO 惰性迁移看不到进度（E8） | 高 |
| 蓝绿、金丝雀发布 | demo 作为预发环境，带冒烟 | 正式站全量发布，没有渐进放量和自动回滚（E15） | 中 |
| 供应链（SLSA、SBOM） | 有 lockfile，用 `npm ci`，多数工作流 `contents: read` 且不保留凭据 | Actions 和镜像没有固定哈希；没有 Dependabot、CodeQL、SBOM 和产物签名（E14） | 高 |
| 备份恢复演练 | systemd 路径每日快照，恢复可回滚，CI 有 `test/backup.sh` | Docker 路径没有备份；没有异地和加密；没有定期恢复演练，也没有 RPO/RTO 的说明（E7） | 高 |
| SLO 与告警、可观测性 | 云端开了 `observability`，有手动的 `diagnose.yml`，有 DO 内的接口日志 | 没有指标端点，没有告警，没有错误预算；私有化只有 journald；健康检查很浅（E8） | 中 |
| 测试金字塔 | 单测 215 个，端到端脚本 108 个，有防漏跑的检查，每晚全量 | 端到端偏重；安全核心函数缺负向单测；selfhost、`install.sh` 和原生端在自动化之外（E11、E22） | 中 |

## 待验证的疑点

1. `environment: demo` 和 `environment: production` 用的 `CLOUDFLARE_API_TOKEN` 是不是按环境隔离的两个令牌，从仓库里看不出来。如果是仓库级的同一个，推送到 demo 就能拿到生产凭据，需要在 GitHub 设置里核实。
2. `wrangler dev --persist-to` 或 Miniflare 的本地 SQLite 和 R2，在断电或 `kill -9` 时的持久性保证（fsync、WAL 检查点）没有验证，这关系到私有化的 RPO。
3. DO 构造函数里的多条建表、加列语句是不是在同一个隐式事务里原子提交，没有验证。如果不是，E8 里「迁移一半」的状态会真实存在。
4. `knowledgeIndex.ts:305` 的 `DROP COLUMN nonce` 之后，回退到旧版本会不会查询失败，没有回放验证。
5. `_headers` 在 Miniflare 直接启动的路径（`runtime.mjs`）下是否生效，没有实测。如果不生效，私有化的网页只剩启动器补的那三个头，没有完整的 CSP。
6. 新开发者本地登录的引导（`.dev.vars` 示例等）可能在仓库根的 `README.md` 或 `docs/` 里，本次没有通读这些文档。
7. Worker 的包体积和冷启动：入口静态导入了 `agent` 等大模块，本次没有构建，没有数据。建议用 `wrangler deploy --dry-run --outdir` 量一次。
8. 依赖里有没有已知漏洞没有查。lockfile 是 2026-12-23 更新的，按要求没有联网跑 audit。
