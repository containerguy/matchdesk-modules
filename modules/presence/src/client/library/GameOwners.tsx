import React, { useEffect, useState } from "react";
import { useI18n } from "../i18n/I18nContext";
import { loadOwnership, type OwnershipItem } from "./ownership-loader";

const MAX_NAMES = 8;

function nameList(names: string[], more: (n: number) => string) {
  if (names.length <= MAX_NAMES) return names.join(", ");
  return `${names.slice(0, MAX_NAMES).join(", ")} ${more(names.length - MAX_NAMES)}`;
}

/** Text der Zeile; null, wenn es nichts zu sagen gibt (niemand im Kreis hat eine Bibliothek). */
export function ownershipText(item: OwnershipItem, t: ReturnType<typeof useI18n>["t"]): string | null {
  if (!item.scope) return null;
  if (item.ownerCount === 0 && item.missingCount === 0) return null;
  const more = (n: number) => t("owners.more", { n });
  const parts: string[] = [];
  if (item.scope === "all") {
    parts.push(item.ownerCount === 1 ? t("owners.allOne") : t("owners.all", { n: item.ownerCount }));
  } else {
    const total = item.ownerCount + item.missingCount + item.unknownCount;
    const key = item.scope === "round" ? "owners.round" : "owners.event";
    parts.push(item.ownerCount === 1 ? t(`${key}One`, { total }) : t(key, { n: item.ownerCount, total }));
  }
  if (item.owners && item.owners.length > 0) {
    parts[0] += `: ${nameList(
      item.owners.map((owner) => (owner.me ? t("owners.me") : owner.name)),
      more
    )}`;
  }
  if (item.missing && item.missing.length > 0) {
    parts.push(t("owners.missing", { names: nameList(item.missing.map((entry) => (entry.me ? t("owners.me") : entry.name)), more) }));
  }
  if (item.installedCount > 0) parts.push(t("owners.installed", { n: item.installedCount }));
  if (item.unknownCount > 0) parts.push(t("owners.unknown", { n: item.unknownCount }));
  return parts.join(" · ");
}

/** Zeile „3 von 5 haben das Spiel: Anna, Ben, du · fehlt: Dora“ unter einer Runde oder Abstimmungsoption. */
export function GameOwners({
  gameTitle,
  mainEventId,
  gameEventId,
  joinedCount,
  userId
}: {
  /** Angemeldeter Benutzer: gehört zum Cache-Schlüssel, damit nach einem Wechsel nichts Fremdes bleibt. */
  userId: string;
  gameTitle: string;
  mainEventId: string | null;
  gameEventId: string | null;
  joinedCount: number | null;
}) {
  const { t } = useI18n();
  const [item, setItem] = useState<OwnershipItem | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadOwnership({ title: gameTitle, mainEventId, gameEventId }, `${userId}|${joinedCount ?? ""}`)
      .then((next) => !cancelled && setItem(next))
      .catch(() => !cancelled && setItem(null));
    return () => {
      cancelled = true;
    };
  }, [gameTitle, mainEventId, gameEventId, joinedCount, userId]);

  const text = item ? ownershipText(item, t) : null;
  if (!text) return null;
  return (
    <p className="item-sub presence-owners" data-testid="presence-owners">
      {text}
    </p>
  );
}
