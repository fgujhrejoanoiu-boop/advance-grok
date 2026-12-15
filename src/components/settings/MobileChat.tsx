import { useState, type FormEvent } from "react";
import { MessageCircle, Send } from "lucide-react";
import { mobileChannels, type MobileChannel, type MobileChatSettings, type MobileRoute } from "../../../shared/mobile-chat";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { ConfirmDialog } from "../ConfirmDialog";
import { Select } from "../Select";
import { CommandLine, SETTINGS_INPUT, SettingsField, SettingsFoldRow, SettingsFormFoot, SettingsGroup, SettingsMark, SettingsRows, Switch } from "../SettingsPrimitives";

const label = (channel: MobileChannel) => t(channel === "telegram" ? "mobileChat.telegram" : "mobileChat.whatsapp");
const emptyRoute = (): MobileRoute => ({ sender: "", roomId: "", approvals: false });

export function MobileChat() {
  const [open, setOpen] = useState<MobileChannel>();
  const [settings, setSettings] = useState<MobileChatSettings>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function load(channel: MobileChannel) {
    setOpen(channel);
    if (settings || loading) return;
    setLoading(true);
    setFailed(false);
    try { setSettings(await api<MobileChatSettings>("/api/mobile-chat")); }
    catch { setFailed(true); }
    finally { setLoading(false); }
  }

  return <SettingsGroup label={t("mobileChat.title")} block="mobile-chat" description={t("mobileChat.description")}>
    <SettingsRows icons>
      {mobileChannels.map((channel) => {
        const connection = settings?.connections[channel];
        const Icon = channel === "telegram" ? Send : MessageCircle;
        const status = connection && (!connection.active ? t("mobileChat.paused") : connection.sendFailed ? t("mobileChat.sendFailed")
          : connection.lastSent ? t("mobileChat.delivered") : t("mobileChat.configured"));
        return <SettingsFoldRow id={"mobile-" + channel} key={channel} title={label(channel)}
          leading={<SettingsMark><Icon /></SettingsMark>} value={status} open={open === channel}
          onToggle={() => open === channel ? setOpen(undefined) : void load(channel)}>
          {settings ? <ConnectionForm settings={settings} channel={channel} onChange={setSettings} /> :
            <div className="flex items-center justify-between gap-3 px-4 py-3 text-[13px] text-ink-secondary">
              {failed ? <><span role="alert">{t("mobileChat.loadFailed")}</span>
                <button type="button" className="ui-button" onClick={() => void load(channel)}>{t("mobileChat.retry")}</button></>
                : <span role="status">{t("mobileChat.loading")}</span>}
            </div>}
        </SettingsFoldRow>;
      })}
    </SettingsRows>
  </SettingsGroup>;
}

function ConnectionForm({ settings, channel, onChange }: {
  settings: MobileChatSettings;
  channel: MobileChannel;
  onChange: (next: MobileChatSettings) => void;
}) {
  const current = settings.connections[channel];
  const telegram = channel === "telegram";
  const [routes, setRoutes] = useState(current?.routes ?? [emptyRoute()]);
  const [working, setWorking] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [changed, setChanged] = useState(false);
  const [revision, setRevision] = useState(0);
  const valid = routes.every((route) => route.sender.trim() && settings.rooms.some((room) => room.id === route.roomId));
  const dirty = () => { setChanged(true); setStatus(""); setError(""); };
  const update = (index: number, patch: Partial<MobileRoute>) => {
    dirty();
    setRoutes(routes.map((route, at) => at === index ? { ...route, ...patch } : route));
  };

  async function act(method: "PUT" | "POST" | "DELETE", body?: unknown) {
    if (working) return;
    setWorking(true);
    setError("");
    setStatus("");
    try {
      const result = await api<MobileChatSettings>("/api/mobile-chat/" + channel, {
        method, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      onChange(result);
      setRoutes(result.connections[channel]?.routes ?? [emptyRoute()]);
      setRevision((value) => value + 1);
      setChanged(false);
      setStatus(t(method === "DELETE" ? "mobileChat.disconnected" : method === "POST" ? "mobileChat.registered" : "common.saved"));
    } catch {
      setError(t(method === "POST" ? "mobileChat.registerFailed" : method === "DELETE" ? "mobileChat.disconnectFailed" : "mobileChat.saveFailed"));
    } finally {
      setWorking(false);
      setConfirm(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || working) return;
    const fields = Object.fromEntries([...new FormData(event.currentTarget)].filter(([, value]) => String(value).trim()));
    void act("PUT", { ...fields, routes });
  }

  function password(name: string, title: string, optional = false) {
    return <SettingsField label={title}>
      <input name={name} type="password" autoComplete="new-password" spellCheck={false} dir="ltr" className={SETTINGS_INPUT}
        required={!current && !optional} minLength={16} placeholder={current ? t("mobileChat.unchanged") : undefined} />
    </SettingsField>;
  }

  return <form onSubmit={save} onChange={dirty} aria-label={label(channel)}>
    <fieldset disabled={working} className="flex min-w-0 flex-col gap-4 px-4 py-4">
      <div className="flex flex-col gap-2 text-[13px] leading-[18px] text-ink-secondary">
        <p>{t(telegram ? "mobileChat.telegramSetup" : "mobileChat.whatsappSetup")}</p>
        <CommandLine command={settings.callback[channel]} copyLabel={t("mobileChat.copy")} />
        {!settings.publicReceiver && <p>{t("mobileChat.https")}</p>}
      </div>
      {settings.rooms.length === 0 ? <p className="text-[13px] text-ink-secondary">{t("mobileChat.noRooms")}</p> : <>
        <div key={revision} className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-3">
          {password("token", t(telegram ? "mobileChat.botToken" : "mobileChat.accessToken"))}
          {password("secret", t(telegram ? "mobileChat.secret" : "mobileChat.appSecret"), telegram)}
          {!telegram && <>
            <SettingsField label={t("mobileChat.phoneId")}>
              <input name="phoneNumberId" inputMode="numeric" dir="ltr" required pattern="[0-9]+" defaultValue={current?.phoneNumberId} className={SETTINGS_INPUT} />
            </SettingsField>
            {password("verifyToken", t("mobileChat.verifyToken"))}
          </>}
        </div>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("mobileChat.trust")}</p>
        {routes.map((route, index) => <fieldset key={index} className="flex min-w-0 flex-col gap-3 border-t border-hairline/40 pt-3">
          <legend className="sr-only">{t("mobileChat.contact", { number: index + 1 })}</legend>
          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-3">
            <SettingsField label={t(telegram ? "mobileChat.chatId" : "mobileChat.phone")}>
              <input type="tel" dir="ltr" autoComplete="off" required value={route.sender} maxLength={24} className={SETTINGS_INPUT}
                onChange={(event) => update(index, { sender: event.target.value })} />
            </SettingsField>
            <SettingsField label={t("mobileChat.room")}>
              <Select value={route.roomId} aria-label={t("mobileChat.room")} onChange={(event) => update(index, { roomId: event.currentTarget.value })}>
                <option value="" disabled>{t("mobileChat.choose")}</option>
                {settings.rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
              </Select>
            </SettingsField>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
            <Switch checked={route.approvals} aria-label={t("mobileChat.approvals")} onClick={() => update(index, { approvals: !route.approvals })} />
            <span>{t("mobileChat.approvals")}</span>
            {routes.length > 1 && <button type="button" className="ui-button ui-button-sm ms-auto"
              onClick={() => { dirty(); setRoutes(routes.filter((_, at) => at !== index)); }}>{t("mobileChat.remove")}</button>}
          </div>
        </fieldset>)}
        <div className="flex flex-wrap gap-2">
          {routes.length < 32 && <button type="button" className="ui-button" onClick={() => { dirty(); setRoutes([...routes, emptyRoute()]); }}>{t("mobileChat.add")}</button>}
          {telegram && current && settings.publicReceiver && <button type="button" disabled={changed} className="ui-button"
            onClick={() => void act("POST")}>{t(current.registered ? "mobileChat.refresh" : "mobileChat.register")}</button>}
        </div>
      </>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </fieldset>
    <SettingsFormFoot status={<span role="status">{working ? t("common.saving") : status}</span>}>
      {current && <button type="button" disabled={working} className="ui-button" onClick={() => setConfirm(true)}>{t("mobileChat.disconnect")}</button>}
      {!!settings.rooms.length && <button type="submit" className="ui-button ui-button-primary" disabled={working || !valid}>{t("common.save")}</button>}
    </SettingsFormFoot>
    <ConfirmDialog open={confirm} title={t("mobileChat.disconnectTitle", { name: label(channel) })} body={t("mobileChat.disconnectBody")}
      confirmLabel={t("mobileChat.disconnect")} pending={working} onCancel={() => setConfirm(false)} onConfirm={() => void act("DELETE")} />
  </form>;
}
