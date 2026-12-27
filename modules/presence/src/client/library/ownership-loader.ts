import { requestJson } from "../api/request";

/** Antwort von POST /api/m/presence/ownership für einen Eintrag. */
export type OwnershipItem = {
  title: string;
  /** Wer gezählt wurde: Runde („dabei“), Event-Teilnehmer, alle. null = nicht sichtbar. */
  scope: "round" | "event" | "all" | null;
  steamAppId: string | null;
  ownerCount: number;
  installedCount: number;
  missingCount: number;
  unknownCount: number;
  /** Nur, wenn der Admin Namen zeigt. */
  owners?: Array<{ name: string; installed: boolean; owned: boolean; me: boolean }>;
  missing?: Array<{ name: string; me: boolean }>;
};

export type OwnershipRequest = { title: string; mainEventId: string | null; gameEventId: string | null };

const BATCH_DELAY_MS = 25;
const MAX_BATCH = 60;
const CACHE_MS = 60_000;

type Pending = { request: OwnershipRequest; resolve: (item: OwnershipItem | null) => void; reject: (error: unknown) => void };

const cache = new Map<string, { at: number; promise: Promise<OwnershipItem | null> }>();
let queue: Pending[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function keyOf(request: OwnershipRequest, version: string | number) {
  return JSON.stringify([request.title, request.mainEventId, request.gameEventId, version]);
}

async function flush() {
  timer = null;
  const batch = queue;
  queue = [];
  for (let start = 0; start < batch.length; start += MAX_BATCH) {
    const chunk = batch.slice(start, start + MAX_BATCH);
    try {
      const result = await requestJson<{ items: OwnershipItem[] }>("/api/m/presence/ownership", {
        method: "POST",
        body: JSON.stringify({ items: chunk.map((entry) => entry.request) })
      });
      chunk.forEach((entry, index) => entry.resolve(result.items[index] ?? null));
    } catch (error) {
      chunk.forEach((entry) => entry.reject(error));
    }
  }
}

/**
 * Viele Runden auf einer Seite → eine Anfrage: Abfragen der nächsten 25 ms werden gesammelt.
 * `version` (z. B. die Zahl „dabei“) gehört zum Cache-Schlüssel, damit Änderungen neu laden.
 */
export function loadOwnership(request: OwnershipRequest, version: string | number = ""): Promise<OwnershipItem | null> {
  const key = keyOf(request, version);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.promise;
  const promise = new Promise<OwnershipItem | null>((resolve, reject) => {
    queue.push({ request, resolve, reject });
    if (!timer) timer = setTimeout(() => void flush(), BATCH_DELAY_MS);
  });
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  return promise;
}

/** Nach eigenen Änderungen (Abgleich an/aus, neu gelesen) alles neu laden. */
export function clearOwnershipCache() {
  cache.clear();
}
