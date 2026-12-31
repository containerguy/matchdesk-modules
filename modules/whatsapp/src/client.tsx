import { useEffect, useState } from "react";
import type { ModuleAdminProps, ModuleClientHost, ModuleProfileProps } from "@matchdesk/module-sdk";

type AdminStatus = { configured: boolean; missing: string[]; webhookSupported: boolean };

export default function createModule(host: ModuleClientHost) {
  const { t, api } = host;

  function Profile(_props: ModuleProfileProps) {
    return <p className="muted empty-state">{t("profile.notAvailable")}</p>;
  }

  function Admin({ settings }: ModuleAdminProps) {
    const [status, setStatus] = useState<AdminStatus | null>(null);
    const [error, setError] = useState<string | null>(null);

    // Nach dem Speichern der Einstellungen neu laden, damit die Liste der fehlenden Angaben stimmt.
    useEffect(() => {
      api<AdminStatus>("/admin/status")
        .then((next) => {
          setStatus(next);
          setError(null);
        })
        .catch((caught: Error) => setError(caught.message));
    }, [settings]);

    if (error) return <p className="error">{error}</p>;
    if (!status) return <p className="muted">…</p>;
    return (
      <div className="whatsapp-admin">
        <p>{status.configured ? t("admin.configured") : t("admin.notConfigured")}</p>
        {status.missing.length > 0 ? (
          <ul>
            {status.missing.map((key) => (
              <li key={key}>{t(`admin.missing.${key}`)}</li>
            ))}
          </ul>
        ) : null}
        {status.webhookSupported ? null : <p className="error">{t("admin.webhookUnsupported")}</p>}
        <p className="muted">{t("admin.scaffold")}</p>
      </div>
    );
  }

  return { Profile, Admin };
}
