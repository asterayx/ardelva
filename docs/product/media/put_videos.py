"""把录屏放回从 Ardelva Pitch Deck 导出的 PowerPoint。

导出 PowerPoint 时视频会变成封面图片。这个脚本找到替代文字以「录屏：」开头的图片，
在同一位置换成对应的 mp4（封面图保留为视频的预览帧），点击即播放。

加 --gif 时换成动态 GIF（1120 宽、每秒 8 帧，由 ffmpeg 从 mp4 转出，装了 gifsicle 时再有损压缩）：放映时自动循环，
Google 幻灯片、Keynote、WPS 里也会动，但画质低于 mp4、文件更大，也不能暂停。

英文版：媒体目录换成英文录屏的目录（同样的 01-meeting/voice.mp4 等文件名）。
用法：python3 put_videos.py [--gif] 导出的.pptx 输出.pptx [媒体目录，默认 docs/product/media]
需要：pip install python-pptx；--gif 还需要 ffmpeg，最好再装 gifsicle（九段合计约 16 MB，不装约 28 MB）
"""
import io, sys, os, shutil, subprocess, tempfile
from pptx import Presentation

GIF_FILTER = ("fps=8,scale=1120:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];"
              "[b][p]paletteuse=dither=none:diff_mode=rectangle")

def to_gif(mp4, cache):
    gif = os.path.join(cache, mp4.replace(os.sep, "_").replace("/", "_") + ".gif")
    if not os.path.exists(gif):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", mp4, "-vf", GIF_FILTER, gif], check=True)
        if shutil.which("gifsicle"):
            subprocess.run(["gifsicle", "--no-warnings", "-O3", "--lossy=30", "--batch", gif], check=True)
    return gif

# 幻灯片上录屏的替代文字里的关键词 → 媒体目录下的文件
VIDEOS = {
    "按下录音": "01-meeting/voice.mp4",
    "灵感随口说": "02-idea/voice.mp4",
    "脑力激荡": "02-idea/brainstorm.mp4",
    "一句话找客户": "05-outreach/full.mp4",
    "一句话排会": "09-schedule/anim.mp4",
    "周会": "01-meeting/anim.mp4",
    "灵感": "02-idea/anim.mp4",
    "建议修改": "03-team/anim.mp4",
    "销售改回款": "04-order/anim.mp4",
    "潜客表": "05-outreach/anim.mp4",
    "定时任务": "06-daily/anim.mp4",
    "内网": "07-private/anim.mp4",
    # 英文版（媒体目录用英文录屏，目录结构相同）
    "Press record": "01-meeting/voice.mp4",
    "Speak an idea": "02-idea/voice.mp4",
    "Brainstorm": "02-idea/brainstorm.mp4",
    "Suggested edit": "03-team/anim.mp4",
    "Payment edit": "04-order/anim.mp4",
    "Find prospects": "05-outreach/full.mp4",
    "morning brief": "06-daily/anim.mp4",
    "books a meeting": "09-schedule/anim.mp4",
    "Intranet models": "07-private/anim.mp4",
}

def alt_text(shape):
    el = shape._element.find(".//{http://schemas.openxmlformats.org/presentationml/2006/main}cNvPr")
    return (el.get("descr") or el.get("title") or "") if el is not None else ""

def main(src, dst, media, gif=False):
    prs = Presentation(src)
    cache = tempfile.mkdtemp() if gif else None
    done = 0
    for no, slide in enumerate(prs.slides, 1):
        pics = [s for s in slide.shapes if s.shape_type == 13]  # 13 = 图片
        targets = [s for s in pics if alt_text(s).startswith(("录屏", "Screen recording"))]
        if not targets:
            # 替代文字没带出来时：按「场景X · 实际操作」认出演示页，取最大的那张图
            text = " ".join(s.text_frame.text for s in slide.shapes if s.has_text_frame)
            if ("实际操作" in text or "LIVE DEMO" in text.upper()) and pics:
                big = max(pics, key=lambda s: s.width * s.height)
                big._alt = text
                targets = [big]
        for shape in targets:
            alt = getattr(shape, "_alt", None) or alt_text(shape)
            key = next((k for k in VIDEOS if k in alt), None)
            if not key:
                print(f"第 {no} 页：没有对应的视频（{alt}）"); continue
            path = os.path.join(media, VIDEOS[key])
            if gif:
                new = slide.shapes.add_picture(to_gif(path, cache), shape.left, shape.top, shape.width, shape.height)
                new._element.nvPicPr.cNvPr.set("descr", alt)
            else:
                poster = io.BytesIO(shape.image.blob)
                new = slide.shapes.add_movie(path, shape.left, shape.top, shape.width, shape.height,
                                             poster_frame_image=poster, mime_type="video/mp4")
            shape._element.addprevious(new._element)  # 放回原来的层次
            shape._element.getparent().remove(shape._element)
            done += 1
            print(f"第 {no} 页：{VIDEOS[key]}")
    prs.save(dst)
    print(f"放回 {done} 段录屏 → {dst}")

if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a != "--gif"]
    if len(args) < 2: sys.exit(__doc__)
    main(args[0], args[1], args[2] if len(args) > 2 else "docs/product/media", gif="--gif" in sys.argv)
