## 反向代理的基本模型与 upstream

Nginx 做反向代理时，一条请求实际跨越两个独立连接：客户端到 Nginx、Nginx 到后端。`client_body_timeout`、`send_timeout` 管前一段，`proxy_*` 系列管后一段；缓冲和头部改写也发生在这两段的交界。排查时先判断请求卡在哪一段，比直接调大超时更有效。

`upstream` 定义后端组，默认采用加权轮询，也可换成 `least_conn` 或 `ip_hash`。`max_fails=2 fail_timeout=10s` 表示在 10 秒内失败 2 次就暂时摘除该节点，摘除持续 10 秒。`keepalive 64` 是**每个 worker 进程**对该 upstream 缓存的空闲长连接数，不是总连接数上限；它还要求后端请求使用 HTTP/1.1，并清空 `Connection` 头：

```nginx
upstream order_api {
    server 10.20.1.11:8080 max_fails=2 fail_timeout=10s;
    server 10.20.1.12:8080 max_fails=2 fail_timeout=10s;
    keepalive 64;
}

location /api/ {
    proxy_pass http://order_api;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
}
```

只写 `keepalive` 而不写后面两行，长连接通常不会生效，后端仍会看到大量短连接。

## 超时与缓冲

| 参数 | 默认值与常见设置 | 实际含义 |
|---|---|---|
| `proxy_connect_timeout` | 默认 60s，内网常设 3s | 与后端建立 TCP 连接的超时，不包含后端处理时间 |
| `proxy_send_timeout` | 默认 60s | 向后端发送请求时，两次连续写操作之间的间隔，不是整个上传的总时长 |
| `proxy_read_timeout` | 默认 60s | 从后端读取响应时，两次连续读操作之间的间隔，是最常见的 504 来源 |

Nginx 的读超时应略大于后端自身超时。例如后端在 25 秒主动返回超时，Nginx 设 30 秒；如果后端无限等待、Nginx 等 60 秒，客户端只会看到 504，而后端线程可能仍被占用。

`proxy_buffering` 默认为 `on`。Nginx 先把后端响应读入内存缓冲区，再按客户端速度发送，必要时写入 `proxy_temp_path` 的临时文件。优点是慢客户端不会拖慢后端；代价是大响应叠加慢客户端会放大内存和磁盘占用。默认缓冲区通常是若干个 4K 或 8K 页，不要在没有抓到内存、磁盘证据时盲目调大。

以下场景应关闭响应缓冲：SSE、需要实时送达的流式响应、大文件下载。可按 location 设置 `proxy_buffering off`，后端也可以对单个响应返回 `X-Accel-Buffering: no`。`proxy_request_buffering` 默认同样为 `on`，表示先收完整请求体再转发；大文件上传可改为 `off`，但后端必须支持边收边处理，失败重试的语义也会变化。

## WebSocket 代理

WebSocket 的前半段是 HTTP/1.1 升级握手，后半段是长-lived 双工连接，因此既要透传升级头，也要重新评估读超时：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

# 在 WebSocket location 中：
proxy_http_version 1.1;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $connection_upgrade;
proxy_read_timeout 3600s;
```

用 `map` 可避免普通 HTTP 请求被强制带上升级头。`proxy_read_timeout` 对 WebSocket 同样生效：默认 60 秒没有读到数据就会断开。生产上不应只依赖超时保活，应用层建议每 30～60 秒发送一次 ping/pong，超时则留作异常连接的兜底清理。若中间还有 LB 或第二层 Nginx，每一层都要透传头部并调整超时。

## Host 与 X-Forwarded 头

反向代理默认只设置 `Host $proxy_host` 和 `Connection: close`，也就是把 Host 换成 upstream 名称。三个变量不能混用：`$http_host` 是客户端原始 Host，可能含端口；`$host` 是规范化后的值，通常不含端口；`$proxy_host` 来自 `proxy_pass`。后端做虚拟主机路由、生成绝对 URL、拼接回调地址或计算签名时，Host 错误会直接变成业务故障。

常见约定是透传 `Host $http_host`，再单独设置：

- `X-Forwarded-For $proxy_add_x_forwarded_for`：在已有链尾追加 `$remote_addr`。左侧可由客户端伪造，后端不能直接取第一个 IP 做风控。
- `X-Forwarded-Proto $scheme`：让后端判断原始协议，用于 HTTPS 重定向和 Cookie 的 `Secure` 属性。若 TLS 在更上层 LB 终止，`$scheme` 可能只是 `http`，必须由可信上层传入真实协议。
- 边缘代理应覆盖或删除客户端自带的 `X-Forwarded-*`，再按统一规则重建；后端只信任固定代理网段，必要时用 realip 模块和 `real_ip_recursive on` 递归求值。

## 常见问题与取舍

| 现象 | 优先检查 | 判断标准 |
|---|---|---|
| 502 | 后端存活、端口、upstream 摘除、响应是否合法 | 通常是建连失败或收到非法响应 |
| 504 | `proxy_read_timeout`、后端慢 SQL/下游调用 | Nginx 等后端数据超时 |
| 499 | 前端或移动端主动取消、客户端超时短于 Nginx | 客户端已断开，不一定是后端故障 |

重试也要保守。`proxy_next_upstream` 默认包含 `error timeout`，但已发送的 POST、PATCH 等非幂等请求默认不会换节点重试，除非显式加入 `non_idempotent`。支付、扣款、发券场景不应为“提升可用性”打开这个选项。日志至少记录 `$upstream_addr`、`$upstream_status`、`$request_time` 和 `$upstream_response_time`，否则 499、504 很难分清责任段。

## 在青岚的实践

生产统一使用 Nginx 1.26.x 稳定版，配置由模板下发，执行 `nginx -t` 通过后才 `reload`。我们不引入 OpenResty 或 API 网关产品：TLS 终止、反向代理和基础头部处理留在 Nginx，鉴权、限流、灰度由后端网关服务完成，避免两套规则不一致。配置变更需经研发负责人陈澄评审，由交付经理叶航安排客户侧变更窗口。

内部参数约定如下：`proxy_connect_timeout 3s`、`proxy_send_timeout 30s`、普通 API 的 `proxy_read_timeout 30s`，后端网关自身超时为 25s；每个 upstream 每 worker 缓存 64 条空闲连接，`keepalive_timeout 60s`、`keepalive_requests 1000`。`client_max_body_size` 为 20m，更大的文件改为对象存储直传，不经过 Nginx 落盘缓冲。WebSocket 使用独立 location，读超时 3600s，应用心跳 45s。

踩过的坑有四类。一是报表同步导出曾出现 504：前端、Nginx、后端分别等待 10s、60s 和不确定时长，陆明后来把后端超时收敛到 25s，超过阈值的导出改为异步任务加轮询。二是移动端 WebSocket 曾每 60 秒断连，齐舟 补齐升级头和长超时，并在 App 端加入 45s 心跳、1/2/4/8 秒退避重连，最大退避 30s。三是默认 Host 让后端生成了以 upstream 名称为域名的回调地址，大客户经理钟言 在联调时发现；现在统一透传 `$http_host`，后端禁止自行拼接 `http://服务名`。四是运营活动中客户端伪造 XFF 左侧 IP，运营主管赵欣 排查后，我们在边缘覆盖转发头，并规定风控只采用可信代理追加的地址。

每次变更灰度一台 Nginx，观察至少 30 分钟；验收指标是 502/504/499 不上升、upstream 响应时间无异常，以及后端短连接数和临时文件目录没有持续增长。
