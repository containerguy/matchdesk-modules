import React, { useEffect, useState } from "react";
import { requestJson } from "../api/request";
import { getErrorMessage } from "../errors/errors";
import { useI18n } from "../i18n/I18nContext";
import { clearOwnershipCache } from "./ownership-loader";

export type MyLibrary = {
  optedOut: boolean;
  apiConfigured: boolean;
  steamLinked: boolean;
  steam: { status: "ok" | "private" | "error" | null; gameCount: number | null; fetchedAt: string | null; error: string | null };
  installed: { count: number | null; reportedAt: string | null };
};

const LIBRARY_ERRORS = new Set([
  "api_key_ungueltig",
  "steam_limit",
  "steam_nicht_erreichbar",
  "steam_antwort_ungueltig",
  "zu_viele_versuche",
  "steam_api_fehlt",
  "kein_steam_konto",
  "abgleich_aus"
]);

/** Profil › Spielkonten: „Wer hat das Spiel?“ – Stand der eigenen Bibliothek und Abgleich an/aus. */
export function LibrarySection() {
  const { t, locale } = useI18n();
  const [data, setData] = useState<MyLibrary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dateFormatter = new Intl.DateTimeFormat(locale === "en" ? "en-US" : "de-DE", { dateStyle: "medium", timeStyle: "short" });
  const formatDate = (iso: string | null) => (iso ? dateFormatter.format(new Date(iso)) : "");
  const errorText = (code: string) => (LIBRARY_ERRORS.has(code) ? t(`library.error.${code}`) : code);

  useEffect(() => {
    requestJson<MyLibrary>("/api/m/presence/library/me")
      .then(setData)
      .catch((caught) => setError(getErrorMessage(caught, locale)));
  }, [locale]);

  async function run(action: () => Promise<MyLibrary>) {
    setBusy(true);
    setError("");
    try {
      setData(await action());
      clearOwnershipCache();
    } catch (caught) {
      // Fehler aus host.api tragen den Code des Servers als message.
      const code = caught instanceof Error ? caught.message : "";
      setError(LIBRARY_ERRORS.has(code) ? errorText(code) : getErrorMessage(caught, locale));
    } finally {
      setBusy(false);
    }
  }

  function steamLine(library: MyLibrary) {
    if (!library.steamLinked) return t("library.steam.noAccount");
    if (!library.apiConfigured) return t("library.steam.notConfigured");
    switch (library.steam.status) {
      case "ok":
        return t("library.steam.ok", { n: library.steam.gameCount ?? 0, time: formatDate(library.steam.fetchedAt) });
      case "private":
        return t("library.steam.private");
      case "error":
        return t("library.steam.error", { reason: errorText(library.steam.error ?? "steam_nicht_erreichbar") });
      default:
        return t("library.steam.pending");
    }
  }

  return (
    <section className="device-panel" aria-label={t("library.title")}>
      <p className="eyebrow">{t("library.eyebrow")}</p>
      <h3>{t("library.title")}</h3>
      <p className="muted">{t("library.help")}</p>
      {error ? <p className="error">{error}</p> : null}
      {data ? (
        <>
          {data.optedOut ? (
            <p className="notice">{t("library.optedOut")}</p>
          ) : (
            <ul className="device-list">
              <li className="device-row">
                <div>
                  <p className="item-title">Steam</p>
                  <p className="item-sub">{steamLine(data)}</p>
                  {data.steamLinked && data.apiConfigured && data.steam.status === "private" ? (
                    <p className="item-sub">
                      <a href="https://steamcommunity.com/my/edit/settings" target="_blank" rel="noreferrer">
                        {t("library.steam.privacyLink")}
                      </a>
                    </p>
                  ) : null}
                </div>
                {data.steamLinked && data.apiConfigured ? (
                  <div className="device-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => void run(() => requestJson<MyLibrary>("/api/m/presence/library/me/refresh", { method: "POST" }))}
                    >
                      {t("library.refresh")}
                    </button>
                  </div>
                ) : null}
              </li>
              <li className="device-row">
                <div>
                  <p className="item-title">{t("library.installed.title")}</p>
                  <p className="item-sub">
                    {data.installed.reportedAt
                      ? t("library.installed.ok", { n: data.installed.count ?? 0, time: formatDate(data.installed.reportedAt) })
                      : t("library.installed.none")}
                  </p>
                </div>
              </li>
            </ul>
          )}
          <div className="action-row">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  requestJson<MyLibrary>("/api/m/presence/library/me", {
                    method: "PUT",
                    body: JSON.stringify({ optedOut: !data.optedOut })
                  })
                )
              }
            >
              {data.optedOut ? t("library.optIn") : t("library.optOut")}
            </button>
          </div>
        </>
      ) : !error ? (
        <p className="muted">{t("presence.loading")}</p>
      ) : null}
    </section>
  );
}
