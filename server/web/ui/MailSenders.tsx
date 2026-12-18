import { useState } from "react";
import { CampaignAPI } from "../lib/campaigns";
import type { CampaignSetup, Sender } from "../../src/mail/campaignTypes";
import type { MailAccount } from "../lib/mail";
import { t } from "../lib/i18n";
import { Modal, errorText, toast } from "./common";
import "./campaigns.css";

type Props = { setup: CampaignSetup; reload: () => void } & (
  | { account: MailAccount; service?: never }
  | { service: "ses" | "smartlead"; account?: never }
);
export function SenderButton(props: Props) {
  const [edit, setEdit] = useState(false);
  const sender = props.setup.senders.find((s) => s.id === (props.account?.id ?? props.service));
  return (
    <>
      <button className="btn sm" onClick={() => setEdit(true)}>
        {props.service === "ses" ? "Amazon SES · " : props.service === "smartlead" ? "Smartlead · " : ""}
        {sender ? t("发件设置") : t("启用发件")}
      </button>
      {edit && <EditSender {...props} saved={sender} close={() => setEdit(false)} />}
    </>
  );
}

function EditSender({ account, service, setup, reload, saved, close }: Props & { saved?: Sender; close: () => void }) {
  const channel = service ?? (account?.auth === "google" ? "gmail" : "smtp");
  const id = account?.id ?? channel;
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const oauth = channel === "gmail" && !setup.gmail.includes(id);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    fail("");
    try {
      await fn();
      reload();
      close();
      toast(t("已保存"));
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const input = (name: string, label: string, value = "", secret = false) => (
    <label className="field">
      <span>{label}</span>
      <input
        required
        className="input"
        name={name}
        autoComplete={secret ? "new-password" : "off"}
        type={secret ? "password" : "text"}
        defaultValue={value}
      />
    </label>
  );
  return (
    <Modal title={account?.email ?? (service === "ses" ? "Amazon SES" : "Smartlead")} onClose={close} protect>
      <form
        className="campaign"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          void act(() =>
            CampaignAPI.post("configure", {
              ...Object.fromEntries(data),
              id,
              outreach: data.has("outreach"),
              newsletter: data.has("newsletter"),
              tracking: data.has("tracking"),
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
              {channel === "smtp" && (
                <>
                  {input("host", t("SMTP 主机（TLS 465）"), saved?.host ?? account?.host.replace(/^imap\./, "smtp."))}
                  {input("username", t("SMTP 用户名"), saved?.username ?? account?.username)}
                  {input("password", t("SMTP 专用密码"), "", true)}
                </>
              )}
              {channel === "ses" && (
                <>
                  {input("from", t("已验证发件邮箱"), saved?.from)}
                  {input("region", t("AWS 区域"), saved?.region ?? "us-east-1")}
                  {input("configurationSet", t("SES 配置集"), saved?.configurationSet)}
                  {input("username", "Access Key ID", saved?.username)}
                  {input("password", "Secret Access Key", "", true)}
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
                  {input("password", "API Key", "", true)}
                </>
              )}
              {service && (
                <>
                  <label className="field">
                    <span>{t("事件回调地址")}</span>
                    <input
                      className="input"
                      readOnly
                      value={setup.callback + "/events/" + service}
                      onFocus={(e) => e.target.select()}
                    />
                  </label>
                  {input(
                    "webhook",
                    service === "ses"
                      ? t("EventBridge 请求头 X-Ardelva-Event-Key（至少 32 位）")
                      : t("Webhook 签名密钥（whsec_）"),
                    "",
                    true,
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
              <label className="field">
                <span>{t("每 24 小时提交上限")}</span>
                <input
                  className="input"
                  type="number"
                  name="limit"
                  min={1}
                  max={100000}
                  required
                  defaultValue={saved?.limit ?? (service ? 500 : 25)}
                />
              </label>
              {channel !== "ses" && (
                <label>
                  <input type="checkbox" name="outreach" defaultChecked={saved?.outreach ?? true} /> {t("客户开发")}
                </label>
              )}
              {channel !== "smartlead" && (
                <>
                  <label>
                    <input type="checkbox" name="newsletter" defaultChecked={saved?.newsletter ?? true} /> Newsletter
                  </label>
                  <label>
                    <input type="checkbox" name="tracking" defaultChecked={saved?.tracking} /> {t("添加打开追踪图片")}
                  </label>
                </>
              )}
              {saved && <p className="hint">{t("变更发件配置会暂停旧活动。未发出的邮件需重新审核。")}</p>}
            </>
          )}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            {saved && (
              <button
                type="button"
                className="btn ghost danger-text"
                onClick={() => void act(() => CampaignAPI.post("remove", { id }))}
              >
                {t("停用发件")}
              </button>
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
  async function save(fields: object) {
    wait(true);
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
  return (
    <>
      <button
        className="btn sm"
        onClick={() => {
          fail("");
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
            <p>{t("授权助理搜索商务联系人。按人补全工作邮箱可能消耗额度，每次调用前需确认。")}</p>
            <label className="field">
              <span>API Key</span>
              <input required className="input" type="password" autoComplete="new-password" name="password" />
            </label>
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            <div className="modal-actions">
              {enabled && (
                <button type="button" disabled={busy} className="btn ghost" onClick={() => void save({ remove: true })}>
                  {t("断开 Apollo")}
                </button>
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
