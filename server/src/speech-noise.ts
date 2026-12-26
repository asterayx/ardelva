// 语音识别静音幻觉与异常复读过滤（供整段转写、实时流定稿与会议转写共用）

const PHANTOM_PATTERNS: RegExp[] = [
  /^(谢谢观看|感谢观看|感谢收看|谢谢收看|谢谢大家的观看|感谢大家的观看|谢谢大家|感谢聆听|谢谢聆听)$/i,
  /^(字幕由.*(?:提供|制作|整理|翻译)|由.*提供字幕|中文字幕.*|字幕志愿者.*|字幕组.*|本视频由.*)$/i,
  /^(请不吝点赞.*|欢迎订阅.*|点赞订阅.*|关注点赞.*|一键三连.*)$/i,
  /^(thanksforwatching|thankyouforwatching|pleasesubscribe|likeandsubscribe|subtitlesby.*|captioningby.*|transcribedby.*|amaraorg|mbc뉴스)$/i,
  /^(ご視聴ありがとうございました|チャンネル登録.*|字幕.*提供.*)$/i,
];

/// 检测模型在低信噪比/静音片段上吐出的异常 N-gram 循环复读（如「的的的的的的的」「谢谢谢谢谢谢谢谢」），
/// 保留正常口语强调（「好好好」「对对对」「哈哈哈」）。
export function isRepetitionHallucination(text: string): boolean {
  const norm = text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
  const chars = Array.from(norm);
  if (chars.length < 10) return false;
  for (let unitLen = 1; unitLen <= 12 && unitLen * 6 <= chars.length; unitLen++) {
    for (let offset = 0; offset < unitLen; offset++) {
      let run = 0;
      let best = 0;
      let prev = "";
      for (let i = offset; i + unitLen <= chars.length; i += unitLen) {
        const cur = chars.slice(i, i + unitLen).join("");
        if (cur === prev) {
          run++;
          if (run > best) best = run;
        } else {
          prev = cur;
          run = 1;
        }
      }
      if (best >= 6 && (best * unitLen) / chars.length >= 0.7) return true;
    }
  }
  return false;
}

/// 识别服务对静音或低信噪比音频常吐出的无意义套话 / 循环幻觉
export function isSpeechNoise(text: string): boolean {
  const stripped = text.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!stripped) return true;
  if (PHANTOM_PATTERNS.some((re) => re.test(stripped))) return true;
  return isRepetitionHallucination(text);
}

export function cleanSpeechNoise(text: string): string {
  const trimmed = text.trim();
  return trimmed && !isSpeechNoise(trimmed) ? trimmed : "";
}
