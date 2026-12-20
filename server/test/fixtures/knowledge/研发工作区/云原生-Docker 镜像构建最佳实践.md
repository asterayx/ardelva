## 核心概念：层、上下文与缓存

镜像可以理解为一组只读层加一份配置；容器启动时，运行时在最上层叠加可写层。`FROM` 确定基础层，`RUN`、`COPY`、`ADD` 通常产生新层，`ENV`、`USER`、`ENTRYPOINT` 等主要修改配置。因此，**在后一层删除前一层产生的文件，只会增加删除标记，不会让镜像变小**；临时文件必须在同一个 `RUN` 中创建并清理，或者干脆不复制到最终阶段。

`docker build .` 最后的 `.` 是构建上下文，不是 Dockerfile 所在目录的简称。上下文中的文件会按 `.dockerignore` 过滤后交给构建器，`.git`、`target`、`node_modules` 若未排除，既拖慢传输，也可能让缓存键频繁变化。

BuildKit 的缓存大致按“父层状态 + 指令 + 相关文件内容 + 基础镜像摘要”计算。某一层失效，后续层通常要重建。所以 Dockerfile 的指令顺序不是风格问题，而是构建耗时问题。

## 多阶段构建与基础镜像选择

### 多阶段构建

多阶段构建允许一个 Dockerfile 包含编译阶段和运行阶段，最终镜像只保留运行所需文件。下面是青岚后端服务的通用形态：

```dockerfile
# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /workspace
COPY pom.xml .
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -q dependency:go-offline
COPY src src
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -q package -DskipTests

FROM eclipse-temurin:21-jre-jammy
RUN groupadd -g 10001 app && \
    useradd -u 10001 -g app -M -s /usr/sbin/nologin app
WORKDIR /app
COPY --from=build --chown=10001:10001 \
    /workspace/target/app.jar app.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "/app/app.jar"]
```

关键点有三个：构建阶段可以安装 JDK、Maven 和编译工具，最终阶段只用 JRE；`COPY --from=build` 只拷贝产物，不拷贝整个构建环境；`--mount=type=cache` 缓存依赖目录，但不会把缓存写进镜像。`dependency:go-offline` 不能保证所有项目完全离线，首次构建仍应允许访问仓库。

### 基础镜像怎么选

- **完整发行版**：兼容性最好，工具齐全，但体积和补丁面较大，适合有本地依赖、字体或复杂启动脚本的服务。
- **slim 系列**：删除部分文档和工具，通常是通用服务的折中项；仍需确认时区、证书和必要共享库。
- **Alpine**：体积小，但使用 musl 而非 glibc。纯静态文件服务影响较小；Java、Native 库、字体、DNS 和时区行为则要逐项验证，不能只看“能启动”。
- **Distroless**：不含常规 Shell 和包管理器，攻击面小，但排障和 exec 进入容器更麻烦，适合已有完善日志、指标和镜像调试流程的团队。
- **Scratch**：只适合静态编译的单一二进制，证书、时区和 CA 配置都要自己处理。

生产标签建议锁定到摘要，并建立定期升级机制；一直使用 `latest` 会让同一份 Dockerfile 在不同时间构建出不同镜像。

## 非 root 用户、体积与多架构

### 运行时安全

`USER` 最好使用数字 UID/GID，例如 `10001:10001`，减少对运行镜像内账号文件的依赖。拷贝文件时显式使用 `COPY --chown`，并单独检查日志、临时目录和挂载卷的写权限。非 root 用户默认不能绑定 1024 以下端口，应由入口网关承担 80/443，或显式授予最小能力，不要为省事改回 root。

密码、 token 不应通过 `ARG` 或 `ENV` 传入，因为配置和历史层可能被读取。需要构建期凭据时，使用 BuildKit secret：

```dockerfile
RUN --mount=type=secret,id=maven_token \
    mvn -s /run/secrets/maven_token package
```

### 镜像体积的判断标准

`docker images` 展示的是通常未压缩的大小，仓库传输和节点拉取关注压缩后的分层，两者都要看，不能只盯一个数字。分析时可用 `dive` 查看每层占用，再判断优化是否有效：删除构建工具、合并临时文件清理、只复制产物，通常有效；在最终阶段 `rm -rf` 另一层的目录，通常无效。体积红线应按业务类型分别设置，而不是要求所有服务都塞进同一个 MB 数字。

### 多架构镜像

多架构发布本质上是构建多个平台镜像，再写入同一个 manifest list；运行时按节点架构选择对应镜像。

```bash
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -t harbor.qinglan.internal/platform/order-service:1.8.0 \
  --push .
```

未显式指定平台时，默认面向构建机架构。QEMU 模拟可以快速验证，但编译、测试和压缩都可能明显变慢；Java 字节码本身跨平台，仍要确认基础镜像、Native 库和启动脚本都有对应架构版本。`--load` 只适合单平台构建到本地，多平台发布通常直接 `--push` 到仓库。

## 常见问题与取舍

| 现象 | 判断与处理 |
|---|---|
| 改一行代码，依赖全部重新下载 | 多半是先 `COPY . .` 再安装依赖；先复制依赖描述文件，再复制源码 |
| 镜像删除文件后仍很大 | 检查是否跨层删除；改为同层清理或多阶段复制 |
| Alpine 上启动成功但业务异常 | 重点核对 musl 兼容性、tzdata、字体、CA 和 Native 库，不必坚持 Alpine |
| Distroless 难排障 | 保留标准镜像用于临时调试，或使用临时调试容器；不要因此长期以 root 运行 |
| 多架构流水线很慢 | 区分 PR 验证与发布构建，发布阶段使用原生架构 Runner |
| 本地能跑、集群权限失败 | 检查数字 UID、卷的属主、只读根文件系统和端口能力 |

这些项没有统一最优解。安全性、兼容性、构建速度和排障便利会相互挤压，应按服务类型记录选择原因，而不是复制同一个 Dockerfile。

## 在青岚的实践

陈澄牵头定的基线是：**后端统一 Java 21，构建镜像用 `maven:3.9-eclipse-temurin-21`，运行镜像用 `eclipse-temurin:21-jre-jammy`；前端用 `node:22-alpine` 构建、`nginx:1.27-alpine` 托管静态资源。** 后端不采用 Alpine，因为我们承担过字体和时区缺失的排查成本；前端没有 JVM 和业务 Native 库，Alpine 的体积收益更直接。所有基础镜像先同步到内部 Harbor，生产按摘要引用。

内部固定参数如下：

- 容器用户统一为 `10001:10001`，工作目录 `/app`；日志只输出 stdout/stderr。
- 后端未压缩镜像红线为 **420 MB**，前端为 **80 MB**；超过红线须在评审中说明增加内容。
- PR 只构建 `linux/amd64`，目标是单服务流水线 **8 分钟内**完成；主干和 Release 同时发布 `amd64/arm64`。
- 生产禁止使用 `latest`。版本标签写语义化版本，另加 `git-<短哈希>` 便于追溯。
- 赵欣运维的基础镜像漏洞扫描中，高危项要求 **7 天内**完成基础镜像或依赖升级。

多架构不是所有项目的默认项。齐舟接入 ARM 客户网关时才增加 `arm64`，并由钟言在方案阶段确认客户节点架构，避免交付后才返工。发布使用原生 ARM Runner，不把 QEMU 当作日常构建方式。

踩过的坑已经写进模板检查项：一是陆明曾把 `COPY . .` 放在依赖安装前，订单服务改一行代码也要重新下载依赖，单次构建约 **11 分钟**；调整顺序并加入 M2 缓存挂载后降到约 **3 分钟**。二是 `.dockerignore` 漏掉 `target`、`node_modules` 和 `.git`，曾把上下文送到约 **1.8 GB**，补齐后降到约 **120 MB**。三是多阶段 `COPY --from` 忘记 `--chown`，非 root 进程无法写日志目录并持续重启，现在模板统一检查属主。四是曾用 QEMU 构建 ARM 版本，单服务约 **22 分钟**，切到原生 Runner 后约 **6 分钟**。五是构建token 曾通过 `ARG` 传入并留在镜像配置中，现已改为 BuildKit secret，并完成凭据轮换。
