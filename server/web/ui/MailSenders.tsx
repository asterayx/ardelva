import { useState } from "react";
import { CampaignAPI } from "../lib/campaigns";
import type { CampaignSetup, Sender } from "../../src/mail/campaignTypes";
import type { MailAccount } from "../lib/mail";
import { t } from "../lib/i18n";
import { Modal, errorText, toast } from "./common";
import "./campaigns.css";

const statusLabel = (s?: Sender) => {
  if (!s) return "";
  if (s.pausedReason) return t("已熔断");
  if (s.status === "live_ready") return t("已就绪");
  if (s.status === "proof_only") return t("待验活");
  return t("未验活");
};

type Props = { setup: CampaignSetup; reload: () => void } & (
  | { account: MailAccount; service?: never; sender?: never }
  | { service: "ses" | "smartlead" | "smtp"; sender?: Sender; account?: never }
);

export function SenderButton(props: Props) {
  const [edit, setEdit] = useState(false);
  const sender =
    props.sender ??
    (props.account
      ? props.setup.senders.find((s) => s.id === props.account!.id)
      : props.service === "ses"
        ? props.setup.senders.find((s) => s.id === "ses")
        : undefined);
  const title = props.sender
    ? (props.sender.name || (props.sender.channel === "smartlead" ? "Smartlead #" + props.sender.campaign : props.sender.from)) +
      " · " +
      statusLabel(props.sender)
    : props.service === "ses"
      ? "Amazon SES · " + (sender ? statusLabel(sender) : t("启用发件"))
      : props.service === "smartlead"
        ? "+ " + t("添加 Smartlead 活动")
        : props.service === "smtp"
          ? "+ " + t("添加独立商业 SMTP")
          : sender
            ? t("发件设置") + " · " + statusLabel(sender)
            : t("启用发件");
  return (
    <>
      <button className="btn sm" onClick={() => setEdit(true)}>
        {title}
      </button>
      {edit && <EditSender {...props} saved={sender} close={() => setEdit(false)} />}
    </>
  );
}

function EditSender({ account, service, setup, reload, saved, close }: Props & { saved?: Sender; close: () => void }) {
  const channel = saved?.channel ?? service ?? (account?.auth === "google" ? "gmail" : "smtp");
  const isStandaloneSmtp = channel === "smtp" && !account;
  const id = saved?.id ?? account?.id ?? (channel === "ses" ? "ses" : "");
  const [error, fail] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [port, setPort] = useState(String(saved?.port ?? (isStandaloneSmtp ? 587 : 465)));
  const [security, setSecurity] = useState<"tls" | "starttls">(
    saved?.security ?? (isStandaloneSmtp ? "starttls" : "tls"),
  );
  const oauth = channel === "gmail" && !setup.gmail.includes(id);
  const act = async (fn: () => Promise<unknown>, keepOpen = false) => {
    setBusy(true);
    fail("");
    setNotice("");
    try {
      const res = (await fn()) as { detail?: string } | undefined;
      reload();
      if (keepOpen) {
        if (res?.detail) setNotice(res.detail);
        toast(t("检查通过"));
      } else {
        close();
        toast(t("已保存"));
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const input = (name: string, label: string, value = "", secret = false, required = true, placeholder = "") => (
    <label className="field">
      <span>{label}</span>
      <input
        required={required}
        className="input"
        name={name}
        placeholder={placeholder}
        autoComplete={secret ? "new-password" : "off"}
        type={secret ? "password" : "text"}
        defaultValue={value}
      />
    </label>
  );
  const modalTitle =
    saved?.name ||
    account?.email ||
    (channel === "ses" ? "Amazon SES" : channel === "smartlead" ? "Smartlead" : t("独立商业 SMTP"));
  return (
    <Modal title={modalTitle} onClose={close} protect>
      <form
        className="campaign"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          void act(() =>
            CampaignAPI.post("configure", {
              ...Object.fromEntries(data),
              id,
              channel,
              standalone: isStandaloneSmtp,
              port: channel === "smtp" ? Number(port) : undefined,
              security: channel === "smtp" ? security : undefined,
              outreach: data.has("outreach"),
              newsletter: data.has("newsletter"),
              tracking: data.has("tracking"),
              plainTextOnly: data.has("plainTextOnly"),
            }),
          );
        }}
      >
        <fieldset disabled={busy}>
          {oauth ? (
            <>
              <p>{t("当前授权仅供收件。请允许 Gmail 发送邮件，授权后返回这里选择用途。")}</p>
              <button
                type="button"
                className="btn primary"
                onClick={() =>
                  void CampaignAPI.authorize(account!.email)
                    .then((r) => location.assign(r.url))
                    .catch((e) => fail(errorText(e)))
                }
              >
                {t("授权 Gmail 发件")}
              </button>
            </>
          ) : (
            <>
              {saved && (
                <div className="campaign-gates">
                  <div className="campaign-gate-row">
                    <strong>{t("Gate 1 渠道验活状态")}：</strong>
                    <span className={saved.status === "live_ready" ? "campaign-gate-ok" : "campaign-gate-warn"}>
                      {statusLabel(saved)}
                    </span>
                  </div>
                  <div className="hint" style={{ margin: "4px 0 0" }}>
                    {saved.verifiedAt ? "✓ " + t("连通已通过") : "○ " + t("待测试连接")}
                    {" · "}
                    {channel === "smartlead"
                      ? saved.webhookAt
                        ? "✓ " + t("已收到真实签名回调")
                        : "○ " + t("待收到真实签名回调")
                      : saved.proofAt
                        ? "✓ " + t("已完成试发给自己")
                        : "○ " + t("待完成试发给自己")}
                    {channel === "ses" &&
                      " · " + (saved.webhookAt ? "✓ " + t("EventBridge 回调已验证") : "○ " + t("待收到 EventBridge 回调"))}
                  </div>
                  {saved.pausedReason && (
                    <div className="campaign-gate-row campaign-gate-err" style={{ marginTop: 6 }}>
                      <span>{t("已触发退信/投诉熔断")}：{saved.pausedReason}</span>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => void act(() => CampaignAPI.resetBreaker(saved.id), true)}
                      >
                        {t("解除熔断")}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {(channel === "smartlead" || isStandaloneSmtp) &&
                input("name", t("配置名称（便于区分多组发件）"), saved?.name ?? "", false, false, t("例如：北美物流首轮"))}
              {channel === "smtp" && (
                <>
                  {isStandaloneSmtp && input("from", t("发件邮箱地址"), saved?.from ?? "", false, true, "sales@yourcompany.com")}
                  {input(
                    "host",
                    t("SMTP 主机"),
                    saved?.host ?? account?.host.replace(/^imap\./, "smtp.") ?? "",
                    false,
                    true,
                    "smtp.provider.com",
                  )}
                  <div className="mail-actions">
                    <label className="field" style={{ flex: 1 }}>
                      <span>{t("端口")}</span>
                      <input
                        required
                        className="input"
                        type="number"
                        value={port}
                        onChange={(e) => {
                          setPort(e.target.value);
                          if (e.target.value === "587") setSecurity("starttls");
                          else if (e.target.value === "465") setSecurity("tls");
                        }}
                      />
                    </label>
                    <label className="field" style={{ flex: 1 }}>
                      <span>{t("加密方式")}</span>
                      <select
                        className="input"
                        value={security}
                        onChange={(e) => setSecurity(e.target.value as "tls" | "starttls")}
                      >
                        <option value="starttls">STARTTLS (587)</option>
                        <option value="tls">隐式 TLS (465)</option>
                      </select>
                    </label>
                    <label className="field" style={{ flex: 1 }}>
                      <span>{t("认证方式")}</span>
                      <select className="input" name="authMode" defaultValue={saved?.authMode ?? "auto"}>
                        <option value="auto">{t("自动（PLAIN / LOGIN）")}</option>
                        <option value="plain">AUTH PLAIN</option>
                        <option value="login">AUTH LOGIN</option>
                      </select>
                    </label>
                  </div>
                  {input("username", t("SMTP 用户名"), saved?.username ?? account?.username ?? "")}
                  {input(
                    "password",
                    t("SMTP 专用密码"),
                    "",
                    true,
                    !saved,
                    saved ? t("留空保留原密钥") : "",
                  )}
                </>
              )}
              {channel === "ses" && (
                <>
                  {input("from", t("已验证发件邮箱"), saved?.from)}
                  {input("region", t("AWS 区域"), saved?.region ?? "us-east-1")}
                  {input("configurationSet", t("SES 配置集"), saved?.configurationSet)}
                  {input("username", "Access Key ID", saved?.username)}
                  {input("password", "Secret Access Key", "", true, !saved, saved ? t("留空保留原密钥") : "")}
                </>
              )}
              {channel === "smartlead" && (
                <>
                  <p className="hint">
                    {t(
                      "使用专用活动。首封主题和正文分别设置为 {{ardelva_subject}} 和 {{ardelva_body}}，在 Smartlead 配置发件人、退订及回复停发。导入运行中的活动可能立即发信。",
                    )}
                  </p>
                  {input("campaign", t("Smartlead 活动 ID"), saved?.campaign)}
                  {input("password", "API Key", "", true, !saved, saved ? t("留空保留原密钥") : "")}
                </>
              )}
              {(channel === "ses" || channel === "smartlead") && (
                <>
                  <label className="field">
                    <span>{t("事件回调地址")}</span>
                    <input
                      className="input"
                      readOnly
                      value={setup.callback + "/events/" + channel}
                      onFocus={(e) => e.target.select()}
                    />
                  </label>
                  {input(
                    "webhook",
                    channel === "ses"
                      ? t("EventBridge 请求头 X-Ardelva-Event-Key（至少 32 位）")
                      : t("Webhook 签名密钥（whsec_）"),
                    "",
                    true,
                    !saved,
                    saved ? t("留空保留原密钥") : "",
                  )}
                </>
              )}
              {channel !== "smartlead" && (
                <label className="field">
                  <span>{t("发件人显示名")}</span>
                  <input className="input" name="display" defaultValue={saved?.display} />
                </label>
              )}
              <label className="field">
                <span>{t("邮件签名")}</span>
                <textarea
                  className="textarea"
                  name="signature"
                  rows={2}
                  maxLength={1000}
                  defaultValue={saved?.signature}
                />
              </label>
              <div className="mail-actions">
                <label className="field" style={{ flex: 1 }}>
                  <span>{t("每 24 小时提交上限")}</span>
                  <input
                    className="input"
                    type="number"
                    name="limit"
                    min={1}
                    max={10000}
                    required
                    defaultValue={saved?.limit ?? (channel === "ses" || channel === "smartlead" ? 500 : 25)}
                  />
                </label>
                {(channel === "gmail" || channel === "smtp") && (
                  <label className="field" style={{ flex: 1 }}>
                    <span>{t("单封发信间隔（秒，防连发风控）")}</span>
                    <input
                      className="input"
                      type="number"
                      name="intervalSec"
                      min={0}
                      max={600}
                      defaultValue={saved?.intervalSec ?? 45}
                    />
                  </label>
                )}
              </div>
              {channel !== "ses" && (
                <>
                  <label>
                    <input type="checkbox" name="outreach" defaultChecked={saved?.outreach ?? true} /> {t("客户开发")}
                  </label>
                  <label>
                    <input type="checkbox" name="plainTextOnly" defaultChecked={saved?.plainTextOnly ?? false} />{" "}
                    {t("客户开发优先使用纯文本（关闭追踪时无 HTML 包装与群发头，提升主收件箱送达率）")}
                  </label>
                </>
              )}
              {channel !== "smartlead" && (
                <>
                  <label>
                    <input
                      type="checkbox"
                      name="newsletter"
                      defaultChecked={saved?.newsletter ?? (channel === "ses")}
                    />{" "}
                    Newsletter
                  </label>
                  <label>
                    <input type="checkbox" name="tracking" defaultChecked={saved?.tracking} /> {t("添加打开追踪图片")}
                  </label>
                </>
              )}
              {saved && (
                <p className="hint">
                  {t("仅修改名称、签名、上限或间隔时无需重填密钥，也不会暂停已有活动或重置验活状态。")}
                </p>
              )}
            </>
          )}
          {notice && <p className="campaign-gate-ok">{notice}</p>}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            {saved && (
              <>
                <button
                  type="button"
                  className="btn ghost danger-text"
                  onClick={() => void act(() => CampaignAPI.post("remove", { id: saved.id }))}
                >
                  {t("停用发件")}
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => void act(() => CampaignAPI.testSender(saved.id), true)}
                >
                  {t("测试连接")}
                </button>
              </>
            )}
            <button type="button" className="btn ghost" onClick={close}>
              {t("取消")}
            </button>
            {!oauth && <button className="btn primary">{t("保存")}</button>}
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

export function ApolloButton({ enabled, reload }: { enabled: boolean; reload: () => void }) {
  const [open, toggle] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [notice, setNotice] = useState("");
  async function save(fields: object) {
    wait(true);
    fail("");
    setNotice("");
    try {
      await CampaignAPI.post("apollo", fields);
      reload();
      toggle(false);
      toast(t("已保存"));
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  async function testConn() {
    wait(true);
    fail("");
    setNotice("");
    try {
      await CampaignAPI.testApollo();
      setNotice(t("Apollo 连接测试通过（mixed_people/api_search 正常）。"));
    } catch (e) {
      fail(errorText(e));
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <button
        className="btn sm"
        onClick={() => {
          fail("");
          setNotice("");
          toggle(true);
        }}
      >
        {enabled ? t("管理 Apollo") : t("连接 Apollo")}
      </button>
      {open && (
        <Modal title="Apollo" onClose={() => toggle(false)} protect>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save({ password: new FormData(e.currentTarget).get("password") });
            }}
          >
            <p>{t("授权助理免费搜索商务联系人，批量补全工作邮箱时合并为单张确认卡（不请求私人邮箱或电话）。")}</p>
            <label className="field">
              <span>API Key</span>
              <input required className="input" type="password" autoComplete="new-password" name="password" />
            </label>
            {notice && <p className="campaign-gate-ok">{notice}</p>}
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            <div className="modal-actions">
              {enabled && (
                <>
                  <button type="button" disabled={busy} className="btn ghost" onClick={() => void save({ remove: true })}>
                    {t("断开 Apollo")}
                  </button>
                  <button type="button" disabled={busy} className="btn ghost" onClick={() => void testConn()}>
                    {t("测试连接")}
                  </button>
                </>
              )}
              <button type="button" className="btn ghost" onClick={() => toggle(false)}>
                {t("取消")}
              </button>
              <button disabled={busy} className="btn primary">
                {t("保存")}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
