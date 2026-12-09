#!/usr/bin/env python3
"""生成 docs/architecture/ 下的架构图（SVG）：统一配色、字体、箭头样式。
用法：python3 docs/architecture/diagrams.py docs/architecture
"""
import os, sys
from xml.sax.saxutils import escape

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)

FONT = "'PingFang SC','Hiragino Sans GB','Noto Sans CJK SC','Noto Sans SC','Microsoft YaHei','WenQuanYi Zen Hei',sans-serif"
MONO = "'SF Mono',Menlo,Consolas,'Noto Sans Mono CJK SC','WenQuanYi Zen Hei Mono',monospace"
INK, INK2, INK3 = "#1F2937", "#4B5563", "#6B7280"

KIND = {
    # 填充, 边框, 标题颜色
    "client":  ("#EAF2FB", "#1078C3", "#0B5A94"),
    "worker":  ("#FFFFFF", "#F38020", "#B45309"),
    "do":      ("#FFF7ED", "#F38020", "#B45309"),
    "store":   ("#F3EEFB", "#7A5AF8", "#5B3FD1"),
    "sandbox": ("#ECFDF5", "#10B981", "#047857"),
    "ext":     ("#F4F5F7", "#9CA3AF", "#374151"),
    "ci":      ("#F4F5F7", "#6B7280", "#374151"),
    "local":   ("#FFFFFF", "#2E8B57", "#1E6B43"),
    "note":    ("#FFFBEB", "#D9A21B", "#92400E"),
}

def tw(s, size):
    """估算文字宽度（CJK 全宽，其余约 0.56 倍字号）"""
    w = 0
    for c in s:
        o = ord(c)
        w += size if (o >= 0x2E80 or c in "，。：；（）、「」…—") else size * 0.56
    return w

class SVG:
    def __init__(self, w, h, title):
        self.w, self.h, self.parts = w, h, []
        self.title = title

    def add(self, s): self.parts.append(s)

    def text(self, x, y, s, size=13, color=INK2, weight=400, anchor="start", mono=False, italic=False):
        fam = MONO if mono else FONT
        st = ' font-style="italic"' if italic else ""
        self.add(f'<text x="{x}" y="{y}" font-family="{fam}" font-size="{size}" fill="{color}" font-weight="{weight}" text-anchor="{anchor}"{st}>{escape(s)}</text>')

    def region(self, x, y, w, h, label, stroke, fill, sub=None):
        self.add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="18" fill="{fill}" stroke="{stroke}" stroke-width="1.6" stroke-dasharray="7 5"/>')
        self.text(x + 18, y + 28, label, 15, stroke, 700)
        if sub: self.text(x + 18 + tw(label, 15) + 12, y + 28, sub, 12.5, INK3)

    def box(self, x, y, w, h, kind, title, lines=(), tsize=14.5, lsize=12.5, center=False, mono_lines=False, bullet=False):
        fill, stroke, tcolor = KIND[kind]
        dash = ' stroke-dasharray="5 4"' if kind == "ext" else ""
        self.add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="1.4"{dash}/>')
        n = 1 + len(lines)
        lh = lsize + 7
        block = tsize + 4 + (len(lines) * lh)
        ty = y + (h - block) / 2 + tsize if center else y + 14 + tsize
        cx = x + w / 2
        if center:
            self.text(cx, ty, title, tsize, tcolor, 700, "middle")
        else:
            self.text(x + 14, ty, title, tsize, tcolor, 700)
        yy = ty + 6
        for ln in lines:
            yy += lh
            s = ("· " + ln) if bullet else ln
            for chunk in [s]:
                if center: self.text(cx, yy, chunk, lsize, INK2, 400, "middle", mono_lines)
                else: self.text(x + 14, yy, chunk, lsize, INK2, 400, "start", mono_lines)
        # 文字宽度检查
        for ln in [title] + list(lines):
            need = tw(("· " + ln) if (bullet and ln != title) else ln, tsize if ln == title else lsize) + 28
            if need > w: print(f"  ! 文字可能超出框：{ln!r} 需要 {need:.0f} > {w}", file=sys.stderr)
        return (x, y, w, h)

    def arrow(self, pts, label=None, lpos=None, color="#6B7280", dashed=False, both=False, lsize=12, lcolor=None, width=1.5):
        d = "M" + " L".join(f"{a},{b}" for a, b in pts)
        da = ' stroke-dasharray="6 5"' if dashed else ""
        ms = ' marker-start="url(#arrS)"' if both else ""
        self.add(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{width}"{da} marker-end="url(#arr)"{ms}/>')
        if label:
            if lpos is None:
                (x1, y1), (x2, y2) = pts[len(pts) // 2 - 1], pts[len(pts) // 2]
                lpos = ((x1 + x2) / 2, (y1 + y2) / 2)
            lx, ly = lpos
            for i, line in enumerate(label.split("\n")):
                wv = tw(line, lsize) + 10
                yy = ly + i * (lsize + 5)
                self.add(f'<rect x="{lx - wv / 2}" y="{yy - lsize + 1}" width="{wv}" height="{lsize + 5}" rx="4" fill="#FFFFFF" fill-opacity="0.92"/>')
                self.text(lx, yy + 2, line, lsize, lcolor or INK2, 500, "middle")

    def save(self, name):
        head = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" viewBox="0 0 {self.w} {self.h}" role="img" aria-label="{escape(self.title)}">
<title>{escape(self.title)}</title>
<defs>
<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker>
<marker id="arrS" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker>
</defs>
<rect width="100%" height="100%" fill="#FFFFFF"/>
'''
        with open(os.path.join(OUT, name), "w") as f:
            f.write(head + "\n".join(self.parts) + "\n</svg>\n")
        print("wrote", name)


def legend(s, x, y, items):
    for i, (kind, label) in enumerate(items):
        fill, stroke, _ = KIND[kind]
        xx = x + i * 0
        yy = y + i * 22
        dash = ' stroke-dasharray="4 3"' if kind == "ext" else ""
        s.add(f'<rect x="{x}" y="{yy - 11}" width="18" height="13" rx="3" fill="{fill}" stroke="{stroke}" stroke-width="1.3"{dash}/>')
        s.text(x + 26, yy, label, 12, INK3)


# ───────────────────────── 图 1：Cloudflare 云端部署总览 ─────────────────────────
def cloud_overview():
    s = SVG(1240, 800, "Ardelva 云端部署架构（Cloudflare）")
    s.text(40, 46, "Ardelva 云端部署架构", 22, INK, 700)
    s.text(40, 72, "所有服务端组件都运行在 Cloudflare 的同一个账号里；每个用户一个 Durable Object，数据彼此隔离", 13.5, INK3)

    # 客户端
    s.region(30, 110, 230, 420, "客户端", "#1078C3", "#F7FAFE")
    s.box(50, 160, 190, 150, "client", "iPhone App", ["云端模式：对话交给服务器", "本机模式：直接调用模型", "执行手机端工具：日历、", "提醒、定位、剪贴板…"])
    s.box(50, 340, 190, 120, "client", "浏览器（网页版）", ["React 单页应用", "和 iPhone 实时同步", "Cookie 会话登录"])

    # Cloudflare
    s.region(300, 110, 600, 620, "Cloudflare", "#F38020", "#FFFBF7", "你的账号 · 按用量计费")
    s.box(325, 160, 550, 128, "worker", "Worker  ·  agent.ardelva.ai", [
        "静态资源：网页（Vite 构建的 React 应用）",
        "/auth/*：Logto 登录回调、iOS 一次性兑换码换设备令牌、退出",
        "/api/*：校验会话（Cookie / Bearer 令牌）后转给该用户的 Durable Object",
    ])
    s.box(325, 330, 300, 250, "do", "Durable Object「UserAgent」", [
        "每个用户一个实例（按用户 ID 定位）",
        "SQLite：对话、记忆、配置、密钥、",
        "  定时任务、运行记录、API 统计",
        "Agent 主循环（模型 ↔ 工具）",
        "WebSocket：多设备实时同步",
        "alarm：任务断点续跑、定时任务、",
        "  每日记忆整理",
        "服务端工具：搜索、网页、HTTP、MCP…",
    ])
    s.box(655, 330, 220, 120, "sandbox", "Sandbox DO + 容器", [
        "每个对话一个容器",
        "run_python：数据分析、画图",
        "不联网 · 10 分钟无操作回收",
    ])
    s.box(655, 480, 220, 100, "store", "R2 存储桶", [
        "ardelva-files",
        "附件原件、提取的文字、",
        "生成的文件（按用户分目录）",
    ])
    s.box(325, 620, 550, 84, "note", "Worker 密钥（wrangler secret put）", [
        "MASTER_KEY（加密用户的 API Key）· OIDC_CLIENT_SECRET · APNs 推送密钥",
        "AUTH_TOKENS（可选的访问令牌）",
    ])

    # 外部服务
    s.region(940, 110, 270, 620, "外部服务", "#9CA3AF", "#FAFAFB", "")
    ext = [
        ("Logto 账号登录", ["auth.asteraix.com（OIDC）"]),
        ("模型服务商", ["tg.asteraix.com（默认）", "Anthropic、OpenAI 等"]),
        ("向量 · 重排 · 语音识别", ["tg.asteraix.com（默认）"]),
        ("搜索 · 网页提取 · 地图", ["Tavily、Jina、高德…（可选）"]),
        ("MCP 服务 · 自定义 API", ["用户自己配置"]),
        ("Apple 推送（APNs）", ["任务完成通知"]),
    ]
    ys = []
    y = 160
    for t, ls in ext:
        h = 64 if len(ls) == 1 else 84
        s.box(960, y, 230, h, "ext", t, ls, tsize=13.5, lsize=12)
        ys.append((y, h))
        y += h + 14

    # GitHub Actions
    s.box(30, 610, 230, 120, "ci", "GitHub Actions", ["推送到 master 后：", "类型检查 → 单元测试 →", "端到端测试 → 构建 → 部署"])

    # 箭头
    s.arrow([(240, 235), (325, 224)], "HTTPS\nWebSocket", (282, 200))
    s.arrow([(240, 400), (290, 400), (290, 250), (325, 250)])
    s.arrow([(600, 288), (600, 330)], "鉴权后转发", (600, 312))
    s.arrow([(625, 390), (655, 390)])
    s.arrow([(625, 530), (655, 530)])
    # DO → 外部服务（模型等）
    s.arrow([(625, 360), (640, 360), (640, 310), (915, 310), (915, 270), (960, 270)], "模型、工具请求", (800, 304))
    # Worker → Logto
    s.arrow([(875, 187), (960, 187)], "OIDC", (918, 180))
    # DO → APNs
    y_apns = ys[5][0] + ys[5][1] / 2
    s.arrow([(625, 560), (640, 560), (640, 600), (915, 600), (915, y_apns), (960, y_apns)], "推送", (800, 594))
    # CI → Cloudflare
    s.arrow([(260, 690), (300, 690)], "wrangler\ndeploy", (280, 650), dashed=True)

    legend(s, 40, 770, [])
    s.text(40, 772, "实线：运行时请求　虚线框：外部 / 可选服务", 12, INK3)
    s.save("cloud-overview.svg")


# ───────────────────────── 图 2：一次对话的流程 ─────────────────────────
def chat_flow():
    W, H = 1180, 900
    s = SVG(W, H, "一次对话的处理流程")
    s.text(40, 46, "一次对话的处理流程", 22, INK, 700)
    s.text(40, 72, "每一步（模型回复、工具结果）都先写进 SQLite 再继续：对象被回收或重新部署后，alarm 从断点接着跑", 13.5, INK3)
    cols = [
        (130, "手机 / 网页", "client"),
        (370, "Worker", "worker"),
        (620, "UserAgent（DO）", "do"),
        (870, "模型服务", "ext"),
        (1070, "工具", "sandbox"),
    ]
    top = 100
    for x, label, kind in cols:
        fill, stroke, tcol = KIND[kind]
        w = max(130, tw(label, 14) + 30)
        dash = ' stroke-dasharray="5 4"' if kind == "ext" else ""
        s.add(f'<rect x="{x - w / 2}" y="{top}" width="{w}" height="40" rx="9" fill="{fill}" stroke="{stroke}" stroke-width="1.4"{dash}/>')
        s.text(x, top + 26, label, 14, tcol, 700, "middle")
        s.add(f'<line x1="{x}" y1="{top + 40}" x2="{x}" y2="{H - 40}" stroke="#D1D5DB" stroke-width="1.3" stroke-dasharray="4 4"/>')
    X = {c[1]: c[0] for c in cols}
    cx, wx, dx, mx, tx = [c[0] for c in cols]

    def step(y, n, a, b, label, dashed=False, color="#4B5563"):
        s.arrow([(a + (6 if b > a else -6), y), (b - (6 if b > a else -6), y)], None, color=color, dashed=dashed)
        mid = (a + b) / 2
        s.add(f'<circle cx="{min(a, b) + 16}" cy="{y - 13}" r="9" fill="{color}"/>')
        s.text(min(a, b) + 16, y - 9, str(n), 11, "#FFFFFF", 700, "middle")
        s.text(min(a, b) + 32, y - 8, label, 12.5, INK2, 500)

    def selfnote(y, x, lines, kind="do", w=230):
        fill, stroke, _ = KIND[kind]
        h = 12 + 19 * len(lines)
        s.add(f'<rect x="{x - w / 2}" y="{y}" width="{w}" height="{h}" rx="7" fill="{fill}" stroke="{stroke}" stroke-width="1.1"/>')
        for i, ln in enumerate(lines):
            s.text(x, y + 20 + i * 19, ln, 12, INK2, 400, "middle")
        return y + h

    y = 185
    step(y, 1, cx, wx, "POST /api/conversations/:id/send")
    y += 42
    step(y, 2, wx, dx, "校验会话 → 转给该用户的 DO")
    y += 20
    e = selfnote(y, dx, ["写入用户消息、召回相关记忆", "排入运行队列，设置 alarm"])
    y = e + 34
    step(y, 3, dx, mx, "请求模型（流式），附带工具列表")
    y += 42
    step(y, 4, mx, dx, "流式返回文字", dashed=True)
    y += 42
    step(y, 5, dx, cx, "WebSocket：delta 事件（逐字显示）", dashed=True, color="#1078C3")
    y += 42
    step(y, 6, mx, dx, "模型要求调用工具", dashed=True)
    y += 20
    e = selfnote(y, dx, ["写入 SQLite（断点）", "有副作用且读过外部内容 → 先问用户"])
    y = e + 34
    step(y, 7, dx, tx, "服务端工具：搜索、网页、MCP、run_python（沙盒）、生成文件…", color="#047857")
    y += 42
    step(y, 8, tx, dx, "工具结果", dashed=True, color="#047857")
    y += 42
    step(y, 9, dx, cx, "手机端工具：client_call 事件（日历、定位…，离线时发推送）", color="#1078C3")
    y += 42
    step(y, 10, cx, wx, "手机执行后 POST tool-results")
    y += 14
    s.arrow([(wx + 6, y), (dx - 6, y)])
    y += 26
    e = selfnote(y, dx, ["回到第 3 步，直到模型给出最终回复", "（每 13 分钟让出一次，由 alarm 续跑）"])
    y = e + 34
    step(y, 11, dx, cx, "WebSocket：run 结束事件；所有设备同步最新消息", dashed=True, color="#1078C3")
    y += 20
    selfnote(y, dx, ["后台：提取 / 整理记忆、生成标题、", "记录运行统计和 API 调用"], w=250)
    s.save("chat-flow.svg")


# ───────────────────────── 图 3：数据存放位置 ─────────────────────────
def data_layout():
    s = SVG(1260, 700, "云端版的数据存放位置")
    s.text(40, 46, "数据存放位置（云端版）", 22, INK, 700)
    s.text(40, 72, "对话和记忆在每个用户自己的 SQLite 里；文件在 R2，按用户分目录；沙盒里的文件是临时的", 13.5, INK3)

    s.region(30, 100, 680, 570, "Durable Object「UserAgent」· 每个用户一个 SQLite", "#F38020", "#FFFBF7")
    L, R, BW = 50, 375, 315
    def grp(x, y, title, lines, kind="do"):
        h = 30 + 21 * len(lines) + 16
        s.box(x, y, BW, h, kind, title, lines, tsize=14, lsize=11.5)
        return y + h
    grp(L, 145, "对话", ["conversations — 对话列表", "messages — 消息正文、工具调用和结果", "runs · queued — 正在运行的任务、排队的插话", "events — 带序号的事件流（断线补发）"])
    grp(R, 145, "记忆", ["memories — 每条记忆 + 向量", "memory_chunks — 以前对话和文档的片段 + 向量", "memory_log — 修改历史（可撤销）", "memory_pending · memory_meta — 待确认、状态"])
    grp(L, 300, "配置与密钥", ["kv — 模型服务商、外部服务、工具、助理设置", "secrets — API Key（用 MASTER_KEY 加密）"])
    grp(R, 300, "账号与设备", ["sessions — 登录的设备（令牌只存哈希）", "auth_codes — iOS 一次性兑换码", "devices — 推送设备"])
    grp(L, 435, "任务与统计", ["tasks — 定时任务", "run_log — 每次运行的步骤、tokens、耗时", "api_calls — 外部 API 调用和沙盒运行（30 天）"])
    s.box(R, 435, BW, 109, "note", "隔离", ["按用户 ID 定位到自己的实例和数据库，", "一个用户访问不到另一个用户的数据"], tsize=14, lsize=11.5)
    s.box(L, 570, 640, 78, "note", "MASTER_KEY 不在数据库里", ["它是 Worker 的密钥（wrangler secret），只有运行中的 Worker 能读取。", "数据库里的 API Key 只是密文：直接拿到数据库文件也读不出明文。"], tsize=14, lsize=11.5)

    X0 = 740
    s.region(X0, 100, 490, 250, "R2 存储桶 ardelva-files", "#7A5AF8", "#FAF8FF")
    s.box(X0 + 20, 140, 450, 84, "store", "u/<用户ID>/att/<随机ID>/<文件名>", ["用户发的附件：图片、PDF、Office 原件", "以及提取出的文字（供模型和沙盒读取）"], tsize=13, lsize=12)
    s.box(X0 + 20, 240, 450, 84, "store", "u/<用户ID>/files/<文件ID>/<文件名>", ["生成的文件：Word、Excel、PPT、PDF、", "沙盒画的图（PNG、SVG）、表格"], tsize=13, lsize=12)

    s.region(X0, 380, 490, 140, "沙盒容器（每个对话一个）", "#10B981", "#F4FDF9")
    s.box(X0 + 20, 420, 450, 80, "sandbox", "/workspace/input · /workspace/output", ["临时：10 分钟无操作回收，文件随之清空", "output/ 里的新文件运行结束后存进 R2"], tsize=13, lsize=12)

    s.region(X0, 540, 490, 130, "iPhone 本机", "#1078C3", "#F7FAFE")
    s.box(X0 + 20, 578, 450, 78, "client", "App 数据 · 钥匙串", ["本机模式的对话、云端对话的缓存、下载的文件", "API Key 存在钥匙串里（云端只存加密后的副本）"], tsize=13, lsize=12)

    s.arrow([(X0 + 400, 420), (X0 + 400, 326)], "存进 R2", (X0 + 400, 368), color="#10B981", lcolor="#047857", lsize=11.5)
    s.arrow([(X0 + 120, 326), (X0 + 120, 420)], "复制附件", (X0 + 120, 368), color="#7A5AF8", lcolor="#5B3FD1", lsize=11.5)
    s.save("data-layout.svg")


# ───────────────────────── 图 4：同一份代码，两种运行方式 ─────────────────────────
def build_deploy():
    s = SVG(1200, 520, "同一份代码，两种运行方式")
    s.text(40, 46, "同一份代码、同一份构建产物，两种运行方式", 22, INK, 700)
    s.text(40, 72, "私有化部署不改业务代码，只换运行环境的配置：自定义域名 → 反向代理，Cloudflare 服务 → 本机模拟 + 本地磁盘 + Docker", 13.5, INK3)

    s.box(40, 200, 200, 110, "ci", "代码仓库", ["server/src、web/", "sandbox/Dockerfile", "wrangler.jsonc"], center=True)
    s.box(300, 190, 260, 130, "worker", "npm run build（Vite）", ["dist/ardelva_agent/", "  index.js · wrangler.json", "dist/client/（网页）"], center=False, mono_lines=True, lsize=12)
    s.arrow([(240, 255), (300, 255)])

    # 云端分支
    s.region(640, 100, 520, 160, "云端版", "#F38020", "#FFFBF7")
    s.box(660, 140, 220, 100, "ci", "wrangler deploy", ["GitHub Actions", "推送到 master 自动部署", "同时构建并上传沙盒镜像"], tsize=13.5, lsize=12)
    s.box(910, 140, 230, 100, "do", "Cloudflare", ["Worker · Durable Object", "R2 · Containers", "agent.ardelva.ai"], tsize=13.5, lsize=12)
    s.arrow([(880, 190), (910, 190)])
    s.arrow([(560, 230), (600, 230), (600, 190), (660, 190)])

    # 私有化分支
    s.region(640, 290, 520, 200, "私有化版", "#2E8B57", "#F5FBF7")
    s.box(660, 330, 220, 140, "local", "selfhost/prepare.mjs", ["从云端配置派生：", "去掉自定义域名", "沙盒指向本机 Docker", "清空云端的默认变量"], tsize=13.5, lsize=12)
    s.box(910, 330, 230, 140, "local", "selfhost/server.mjs", ["wrangler dev（workerd）", "数据持久化到磁盘", "挡掉 /cdn-cgi 调试接口", "systemd 管理、自动重启"], tsize=13.5, lsize=12)
    s.arrow([(880, 400), (910, 400)])
    s.arrow([(560, 280), (600, 280), (600, 400), (660, 400)])

    s.box(40, 350, 300, 112, "note", "唯一的代码差异", ["可选变量 PUBLIC_URL：放在反向代理", "后面时，用对外地址算登录回调和", "Cookie。云端版不设置，行为不变。"], tsize=13.5, lsize=12)
    s.save("build-deploy.svg")


# ───────────────────────── 图 5：私有化部署架构 ─────────────────────────
def selfhost_overview():
    s = SVG(1240, 860, "Ardelva 私有化部署架构")
    s.text(40, 46, "Ardelva 私有化部署架构", 22, INK, 700)
    s.text(40, 72, "整套服务装在客户自己的服务器上：网页、Agent、记忆、对话、文件、代码沙盒都在客户的域内", 13.5, INK3)

    s.region(30, 100, 920, 720, "客户的域（内网 / 自己的 VPS）· 数据不出域", "#2E8B57", "#F7FCF9")
    # 客户端
    s.box(55, 150, 180, 110, "client", "员工的 iPhone", ["填客户服务器地址", "令牌或企业账号登录"])
    s.box(55, 290, 180, 90, "client", "浏览器（网页版）", ["同一个网页应用"])

    # 服务器
    s.region(270, 140, 455, 660, "Ardelva 服务器", "#4B5563", "#FFFFFF", "Ubuntu / Debian")
    s.box(290, 180, 415, 64, "local", "Caddy · 443", ["HTTPS 证书自动申请和续期，转发到 127.0.0.1:8787"], tsize=14, lsize=12)
    s.box(290, 270, 415, 84, "local", "selfhost/server.mjs · 8787（systemd 服务 ardelva）", ["只转发应用自己的请求和 WebSocket", "挡掉 /cdn-cgi 调试接口 · Worker 异常退出自动重启"], tsize=13.5, lsize=12)
    s.box(290, 380, 415, 160, "do", "workerd（wrangler dev）· 127.0.0.1:8788", [
        "和云端完全相同的 Worker 代码（dist/）",
        "UserAgent：每个用户一个 SQLite",
        "Agent 主循环、WebSocket、alarm（定时任务）",
        "Sandbox：每个对话一个沙盒",
        "R2 存储 → 本地磁盘",
    ], tsize=13.5, lsize=12.5, bullet=True)
    s.box(290, 575, 200, 110, "sandbox", "Docker 沙盒容器", ["同一个沙盒镜像", "不联网 · 每个对话一个", "10 分钟无操作回收"], tsize=13.5, lsize=12)
    s.box(505, 575, 200, 130, "store", "/var/lib/ardelva", ["state/ — 数据库和文件", "ardelva.env — 主密钥等", "backups/ — 每天 03:30", "整个目录就是全部数据"], tsize=13.5, lsize=12)
    s.box(290, 720, 415, 64, "note", "systemd", ["ardelva（服务）· ardelva-backup.timer（每日备份）"], tsize=13.5, lsize=12)

    # 域内其他服务
    s.box(760, 150, 170, 90, "local", "企业 IdP（可选）", ["OIDC：Keycloak、", "Authentik、Logto…"], tsize=13.5, lsize=12)
    s.box(760, 270, 170, 110, "local", "内部模型服务", ["vLLM、Ollama 等", "OpenAI 兼容接口", "向量 · 重排 · 语音"], tsize=13.5, lsize=12)
    s.box(760, 410, 170, 90, "local", "内部系统", ["MCP 服务", "内网 HTTP API"], tsize=13.5, lsize=12)

    # 域外
    s.region(980, 100, 230, 720, "域外（可选）", "#9CA3AF", "#FAFAFB")
    s.box(995, 150, 200, 90, "ext", "外部模型服务", ["Anthropic、OpenAI…", "不配置就不会用"], tsize=13.5, lsize=12)
    s.box(995, 270, 200, 90, "ext", "搜索 · 网页读取", ["Agent 读取公网网页", "可在工具里关闭"], tsize=13.5, lsize=12)
    s.box(995, 390, 200, 90, "ext", "Apple 推送", ["默认不启用", "需要 APNs 密钥"], tsize=13.5, lsize=12)
    s.box(995, 510, 200, 110, "ext", "安装和升级时", ["软件源、npm 包、", "Docker 镜像", "（可做离线安装包）"], tsize=13.5, lsize=12)

    # 箭头
    s.arrow([(235, 205), (260, 205), (260, 212), (290, 212)], None, color="#1078C3")
    s.arrow([(235, 335), (260, 335), (260, 225), (290, 225)], None, color="#1078C3")
    s.arrow([(260, 290), (260, 291)], "HTTPS", (260, 282), color="#1078C3", width=0.01)
    s.arrow([(497, 244), (497, 270)])
    s.arrow([(497, 354), (497, 380)])
    s.arrow([(390, 540), (390, 575)])
    s.arrow([(605, 540), (605, 575)])
    s.arrow([(705, 420), (735, 420), (735, 195), (760, 195)])
    s.arrow([(705, 440), (745, 440), (745, 325), (760, 325)])
    s.arrow([(705, 460), (760, 460)])
    s.arrow([(705, 525), (965, 525), (965, 195), (995, 195)], "由配置决定，可以不用", (835, 520), dashed=True, color="#9CA3AF", lsize=11.5, lcolor=INK3)
    s.arrow([(965, 315), (995, 315)], None, dashed=True, color="#9CA3AF")
    s.save("selfhost-overview.svg")


# ───────────────────────── 图 6：组织和团队空间 ─────────────────────────
def org_overview():
    s = SVG(1260, 760, "组织和团队空间的架构")
    s.text(40, 46, "组织和团队空间（设计稿）", 22, INK, 700)
    s.text(40, 72, "个人数据仍在各自的 UserAgent 里，别人读不到；共享内容放在团队空间（Space），授权在数据所在的 Durable Object 里检查", 13.5, INK3)

    s.box(40, 130, 220, 110, "client", "网页 · iPhone · Mac", ["「个人 / 组织」切换", "打开空间时多连一个 WebSocket"], tsize=14, lsize=11.5)
    s.box(330, 115, 260, 140, "worker", "Worker", ["验证会话（和现在一样）", "/api/… → 自己的 UserAgent", "/api/o/<组织>/… → Org", "/api/o/<组织>/s/<空间>/… → Space"], tsize=14.5, lsize=11.5)
    s.box(330, 330, 260, 120, "do", "Directory（全局一个）", ["用户 → 组织", "邮箱 → 待处理邀请", "已验证域名 → 组织（P4）"], tsize=14, lsize=11.5)

    s.region(650, 100, 580, 380, "每个组织", "#F38020", "#FFFBF7")
    s.box(670, 145, 230, 300, "do", "Org（每个组织一个）", ["成员、组、角色", "邀请、邀请链接", "策略", "组织配置：模型、向量、", "重排、语音识别、搜索…", "组织 Key（组织 DEK 加密）", "空间列表、分享链接索引", "审计日志（只记操作）", "用量汇总", "version：成员变化时加一"], tsize=14, lsize=11.5)
    s.box(985, 145, 225, 300, "do", "Space（每个空间一个）", ["grants：人 / 组 / 全员 × 级别", "页面收紧", "成员和组：按 Org 版本缓存", "共享笔记（三方合并）", "空间记忆（组织的向量服务）", "空间对话（runner，带发起人）", "空间说明、技能、定时任务", "", "复用 notes/、memory/、", "runner.ts 的代码"], tsize=14, lsize=11.5)

    s.region(650, 510, 580, 220, "每个用户（不变）", "#1078C3", "#F7FAFE")
    s.box(670, 555, 540, 150, "do", "UserAgent", ["私人对话、个人记忆、个人笔记、邮箱和日历连接、设备、个人配置", "新增：所在组织和空间的缓存", "别人读写不到，管理员也读不到（自己建的只读分享链接除外）"], tsize=14, lsize=11.5)

    s.region(30, 510, 560, 220, "R2 ardelva-files", "#7A5AF8", "#FAF8FF")
    s.box(50, 555, 520, 44, "store", "u/<用户ID>/ — 个人附件、生成的文件（现有）", [], tsize=12.5)
    s.box(50, 609, 520, 44, "store", "s/<空间ID>/ — 空间里的附件和文件", [], tsize=12.5)
    s.box(50, 663, 520, 44, "store", "o/<组织ID>/ — 品牌等组织级文件；快照放在 u/ 或 s/ 下", [], tsize=12.5)

    s.arrow([(260, 185), (330, 185)], "HTTPS · WS", (295, 172), lsize=11)
    s.arrow([(460, 255), (460, 330)], "登录时查组织、邀请", (460, 292), lsize=11.5)
    s.arrow([(590, 160), (670, 160)], None)
    s.arrow([(590, 230), (630, 230), (630, 120), (1097, 120), (1097, 145)], None)
    s.arrow([(590, 245), (640, 245), (640, 630), (670, 630)], None)
    s.arrow([(985, 300), (900, 300)], "查成员", (942, 292), dashed=True, lsize=11)
    s.arrow([(1097, 555), (1097, 445)], "私人对话检索：只查有权限的空间\n（并行查询，合并后重排）", (1097, 492), color="#1078C3", lcolor="#0B5A94", lsize=11)
    s.arrow([(1000, 445), (1000, 465), (625, 465), (625, 631), (570, 631)], None, color="#7A5AF8")
    s.arrow([(670, 690), (605, 690), (605, 577), (570, 577)], None, color="#7A5AF8")
    s.save("org-overview.svg")


cloud_overview()
chat_flow()
data_layout()
build_deploy()
selfhost_overview()
org_overview()
