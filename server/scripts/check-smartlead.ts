import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { smartleadCampaign } from "../src/mail/smartlead";
import { validSigningSecret, verifySmartlead } from "../src/mail/events";

const required = ["EMAIL_SENT", "EMAIL_OPEN", "EMAIL_LINK_CLICK", "EMAIL_REPLY", "EMAIL_BOUNCE", "LEAD_UNSUBSCRIBED"];

class CheckError extends Error {}

export async function checkSmartlead(env: NodeJS.ProcessEnv, send = fetch, log = console.log) {
  const key = env.SMARTLEAD_API_KEY?.trim();
  const id = env.SMARTLEAD_CAMPAIGN_ID?.trim();
  const url = env.SMARTLEAD_WEBHOOK_URL?.trim();
  const secret = env.SMARTLEAD_WEBHOOK_SECRET?.trim();
  const sample = env.SMARTLEAD_WEBHOOK_SAMPLE;
  try {
    if (!key || !id || !/^[1-9]\d*$/.test(id))
      throw new CheckError("请配置 SMARTLEAD_API_KEY 和正整数 SMARTLEAD_CAMPAIGN_ID。");
    if (secret && !validSigningSecret(secret)) throw new CheckError("SMARTLEAD_WEBHOOK_SECRET 格式不正确。");
    const get = async (path: "" | "/webhooks") => {
      const res = await smartleadCampaign(id, key, { path }, send);
      if (!res.ok) throw new CheckError((path ? "读取回调" : "读取活动") + "失败，HTTP " + res.status);
      return res.json();
    };
    const campaign = await get("");
    if (!campaign || typeof campaign !== "object" || !("id" in campaign) || String(campaign.id) !== id)
      throw new CheckError("活动 ID 与返回值不匹配。");
    log("X-API-Key 读取指定活动成功。");
    if (!("status" in campaign) || campaign.status !== "PAUSED") throw new CheckError("请使用已暂停的内部测试活动。");
    const hooks = await get("/webhooks");
    if (!Array.isArray(hooks)) throw new CheckError("回调列表格式不正确。");
    if (!url) throw new CheckError("已读取回调列表。请配置 SMARTLEAD_WEBHOOK_URL 以核对目标地址。");
    if (!/^https:\/\/[^/?#\s]+\/api\/outbound\/[a-f0-9]{64}\/events\/smartlead$/.test(url))
      throw new CheckError("请使用设置页中完整的 Smartlead HTTPS 回调地址。");
    const matches = hooks.filter((h) => h?.webhook_url === url && String(h.email_campaign_id) === id);
    if (matches.length !== 1) throw new CheckError("未找到唯一匹配该活动和地址的回调。");
    const hook = matches[0];
    if (hook.is_active === false || hook.enabled === false) throw new CheckError("回调已停用。");
    const missing = required.filter((type) => !Array.isArray(hook.event_types) || !hook.event_types.includes(type));
    if (missing.length) throw new CheckError("回调缺少事件 " + missing.join(", "));
    log("活动已暂停，回调地址和六项事件订阅匹配。");
    const remote = hook.signing_secret;
    if (typeof remote === "string" && validSigningSecret(remote)) {
      if (secret && (secret.length !== remote.length || !timingSafeEqual(Buffer.from(secret), Buffer.from(remote))))
        throw new CheckError("本地签名密钥与服务商返回的密钥不匹配。");
      log(secret ? "本地与服务商签名密钥匹配。" : "服务商返回的签名密钥格式有效，未对比本地密钥。");
    } else if (!secret || !sample) {
      throw new CheckError("未取得有效签名密钥。请核对签名配置，或提供本地密钥和已签名的回调样本。");
    } else log("服务商未返回可核对的签名密钥，仅验证本地样本。");
    if (sample) {
      const { headers, body } = JSON.parse(await readFile(sample, "utf8"));
      const h = new Headers(headers);
      // Offline evidence only. Never forward the sample or relax the live replay window.
      const signedAt = Number(h.get("webhook-timestamp")) * 1000;
      if (
        typeof body !== "string" ||
        !Number.isSafeInteger(signedAt) ||
        signedAt <= 0 ||
        !(await verifySmartlead(h, body, secret ?? remote, signedAt)) ||
        String(JSON.parse(body)?.campaign_id) !== id
      )
        throw new CheckError("回调样本验签失败或所属活动不匹配。");
      log("离线样本签名和活动 ID 匹配，未检查实时到达或时效。");
    } else log("未提供 SMARTLEAD_WEBHOOK_SAMPLE，未验证实际回调签名。");
    log("只读检查结束，未验证导入权限或真实投递。");
    return true;
  } catch (error) {
    // Provider payloads and errors can contain credentials or contact details.
    log(error instanceof CheckError ? error.message : "检查失败，请核对网络、响应格式及样本文件。");
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await checkSmartlead(process.env))) process.exitCode = 1;
}
