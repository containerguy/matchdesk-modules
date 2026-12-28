import { useCallback, useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import type { ModuleAdminProps, ModuleClientHost, ModuleProfileProps } from "@matchdesk/module-sdk";

type Me = {
  configured: boolean;
  botUsername: string | null;
  linked: boolean;
  blocked: boolean;
  telegramUsername: string | null;
  linkedAt: string | null;
};

type LinkInfo = { url: string; bot: string; code: string; expiresAt: string };

type AdminStatus = {
  configured: boolean;
  botUsername: string | null;
  linked: number;
  blocked: number;
  ownLinked: boolean;
  lastPollAt: string | null;
  error: string | null;
};

export default function createModule(host: ModuleClientHost) {
  const { t, api } = host;

  /** QR-Code als SVG, damit man den Link mit dem Handy öffnen kann, wenn am PC kein Telegram installiert ist. */
  function QrCode({ text, size = 200 }: { text: string; size?: number }) {
    const svg = useMemo(() => {
      const qr = qrcode(0, "M");
      qr.addData(text);
      qr.make();
      const count = qr.getModuleCount();
      const quiet = 4;
      const total = count + quiet * 2;
      let path = "";
      for (let row = 0; row < count; row += 1) {
        for (let col = 0; col < count; col += 1) {
          if (qr.isDark(row, col)) path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
        }
      }
      return { total, path };
    }, [text]);
    return (
      <svg
        role="img"
        aria-label={t("page.qrAlt")}
        viewBox={`0 0 ${svg.total} ${svg.total}`}
        width={size}
        height={size}
        shapeRendering="crispEdges"
        style={{ background: "#fff", display: "block", maxWidth: "100%", height: "auto" }}
      >
        <path d={svg.path} fill="#000" />
      </svg>
    );
  }

  function LinkWays({ info }: { info: LinkInfo }) {
    const [copied, setCopied] = useState(false);
    const command = `/start ${info.code}`;
    async function copy() {
      try {
        await navigator.clipboard.writeText(command);
        setCopied(true);
      } catch {
        setCopied(false);
      }
    }
    return (
      <div className="telegram-link-ways">
        <p className="muted">{t("page.waiting")}</p>
        <h4>{t("page.wayApp")}</h4>
        <p>
          <a className="button-link" href={info.url} target="_blank" rel="noreferrer noopener">
            {t("page.openApp")}
          </a>
        </p>
        <p className="muted">{t("page.wayAppHint")}</p>
        <h4>{t("page.wayPhone")}</h4>
        <QrCode text={info.url} />
        <h4>{t("page.wayManual")}</h4>
        <p className="muted">{t("page.wayManualHint", { bot: `@${info.bot}` })}</p>
        <p>
          <code>{command}</code>{" "}
          <button type="button" className="secondary" onClick={copy}>
            {copied ? t("page.copied") : t("page.copy")}
          </button>
        </p>
      </div>
    );
  }

  function Profile(_props: ModuleProfileProps) {
    const [me, setMe] = useState<Me | null>(null);
    const [linkInfo, setLinkInfo] = useState<LinkInfo | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(() => {
      api<Me>("/me")
        .then((next) => {
          setMe(next);
          if (next.linked && !next.blocked) setLinkInfo(null);
        })
        .catch((caught: Error) => setError(caught.message));
    }, []);

    useEffect(() => {
      load();
      return host.onRealtime("link_changed", load);
    }, [load]);

    async function link() {
      setBusy(true);
      setError(null);
      try {
        // Nicht automatisch öffnen: Ohne installierte Telegram-App passiert auf t.me bei „Start Bot“ nichts.
        // Stattdessen drei Wege anbieten (App, QR-Code fürs Handy, Befehl zum Abtippen).
        setLinkInfo(await api<LinkInfo>("/link", { method: "POST", body: "{}" }));
      } catch (caught) {
        setError((caught as Error).message);
      } finally {
        setBusy(false);
      }
    }

    async function unlink() {
      setBusy(true);
      try {
        await api("/link", { method: "DELETE" });
        load();
      } catch (caught) {
        setError((caught as Error).message);
      } finally {
        setBusy(false);
      }
    }

    if (!me) return <p className="muted">{error ?? "…"}</p>;
    return (
      <section className="telegram-page">
        {error ? <p className="error">{error}</p> : null}
        {!me.configured ? <p className="muted">{t("page.notConfigured")}</p> : null}
        {me.configured && me.linked && !me.blocked ? (
          <>
            <p>{me.telegramUsername ? t("page.linkedAs", { name: `@${me.telegramUsername}` }) : t("page.linked")}</p>
            <p className="muted">{t("page.turnOn")}</p>
            <button type="button" className="secondary danger" disabled={busy} onClick={unlink}>
              {t("page.unlink")}
            </button>
          </>
        ) : null}
        {me.configured && (!me.linked || me.blocked) ? (
          <>
            <p>{me.blocked ? t("page.blocked") : t("page.intro", { bot: me.botUsername ? `@${me.botUsername}` : "Bot" })}</p>
            <button type="button" disabled={busy || !me.botUsername} onClick={link}>
              {t("page.link")}
            </button>
            {linkInfo ? <LinkWays info={linkInfo} /> : null}
          </>
        ) : null}
      </section>
    );
  }

  function Admin(_props: ModuleAdminProps) {
    const [status, setStatus] = useState<AdminStatus | null>(null);
    const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(() => {
      api<AdminStatus>("/admin/status")
        .then(setStatus)
        .catch((caught: Error) => setNote({ text: caught.message, error: true }));
    }, []);
    useEffect(load, [load]);

    async function sendTest() {
      setBusy(true);
      setNote(null);
      try {
        await api("/admin/test", { method: "POST", body: "{}" });
        setNote({ text: t("admin.testOk"), error: false });
      } catch (caught) {
        setNote({ text: (caught as Error).message, error: true });
      } finally {
        setBusy(false);
      }
    }

    if (!status) return <p className="muted">{note?.text ?? "…"}</p>;
    return (
      <div className="telegram-admin">
        <p>
          {status.configured
            ? t("admin.configured", { bot: status.botUsername ? `@${status.botUsername}` : "?" })
            : t("admin.notConfigured")}
        </p>
        {status.error ? <p className="error">{status.error}</p> : null}
        <p>{t("admin.linked", { linked: status.linked, blocked: status.blocked })}</p>
        {status.ownLinked ? (
          <button type="button" disabled={busy} onClick={sendTest}>
            {t("admin.test")}
          </button>
        ) : (
          <p className="muted">{t("admin.linkFirst")}</p>
        )}
        {note ? <p className={note.error ? "error" : "muted"}>{note.text}</p> : null}
      </div>
    );
  }

  return { Profile, Admin };
}
