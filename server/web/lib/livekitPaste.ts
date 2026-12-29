// LiveKit 的连接信息要三样：地址、API Key、API Secret。用户只粘贴一整段，这里认出各是哪一样。
export interface LiveKitCredentials { url: string; apiKey: string; apiSecret: string }

const named: [keyof LiveKitCredentials, RegExp][] = [
  // Secret 要在 Key 前面认：名字里都有 api
  ["apiSecret", /^(?:.*[_\s-])?(?:api[_\s-]?)?secret$/i],
  ["apiKey", /^(?:.*[_\s-])?(?:api[_\s-]?)?key$/i],
  ["url", /^(?:.*[_\s-])?(?:url|host|server|address|地址)$/i],
];
const clean = (v: string) => v.trim().replace(/^["'`]+|["'`,;]+$/g, "").trim();

/// 认得环境变量（LIVEKIT_URL=…）、「API Key: …」这类带名字的写法，也认得不带名字的三行；认不出的留空
export function parseLiveKit(text: string): LiveKitCredentials {
  const out: LiveKitCredentials = { url: "", apiKey: "", apiSecret: "" };
  const rest: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const pair = /^["']?([^=:"']+?)["']?\s*[=:：]\s*(.+)$/.exec(line);
    const field = pair && !/^(?:wss?|https?)$/i.test(pair[1]!) ? named.find(([, re]) => re.test(pair[1]!.trim()))?.[0] : undefined;
    if (field) out[field] ||= clean(pair![2]!);
    else rest.push(...line.split(/\s+/).map(clean).filter(Boolean));
  }
  out.url ||= rest.find((v) => /^(?:wss?|https?):\/\/\S+$/i.test(v)) ?? "";
  // 不带名字时：LiveKit 生成的 Key 以 API 开头，剩下最长的一串是 Secret
  out.apiKey ||= rest.find((v) => /^API[A-Za-z0-9]{6,}$/.test(v)) ?? "";
  out.apiSecret ||= rest.filter((v) => /^[A-Za-z0-9+/=_-]{20,}$/.test(v) && v !== out.apiKey).sort((a, b) => b.length - a.length)[0] ?? "";
  // 控制台里的地址有时只有主机名
  if (!out.url) out.url = rest.find((v) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.livekit\.cloud$/i.test(v)) ?? "";
  if (out.url && !/^[a-z]+:\/\//i.test(out.url)) out.url = "wss://" + out.url;
  return out;
}
