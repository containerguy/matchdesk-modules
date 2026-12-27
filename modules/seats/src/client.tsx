import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import qrcode from "qrcode-generator";
import type { ModuleClientHost, ModuleEventNoticeProps, ModulePageProps } from "@matchdesk/module-sdk";

type Person = { id: string; username: string; displayName: string | null };
type Seat = { id: string; label: string; x: number; y: number; locked: boolean; occupant: Person | null; checkedIn: boolean };
type Participant = Person & {
  seatId: string | null;
  seatLabel: string | null;
  checkedIn: boolean;
  checkedInAt: string | null;
  method: "qr" | "manual" | null;
};
type Overview = {
  event: { id: string; name: string; status: string };
  manage: boolean;
  ended: boolean;
  selfSelect: boolean;
  image: { type: string; version: string } | null;
  seats: Seat[];
  me: { joined: boolean; seatId: string | null; seatLabel: string | null; checkedIn: boolean; checkedInAt: string | null; canPick: boolean };
  counts: { joined: number; checkedIn: number; seats: number };
  participants: Participant[];
};
type EventChoice = { id: string; name: string; status: string; canManage: boolean };
type CheckinState = {
  event: { id: string; name: string; status: string };
  joined: boolean;
  checkinOpen: boolean;
  checkedIn: boolean;
  checkedInAt: string | null;
  seatLabel: string | null;
  already?: boolean;
};

/** Größte Kantenlänge und Zielgröße beim Verkleinern des Raumplans (Server nimmt bis 700 KB). */
const MAX_EDGE = 2400;
const MAX_UPLOAD_BYTES = 680 * 1024;

const nameOf = (person: Person) => person.displayName || person.username;

/** Link im Eingangs-QR-Code. Das Geheimnis steht im Hash und geht so nie in Server-Logs. */
export function checkinUrl(token: string, location: Pick<Location, "origin" | "pathname"> = window.location) {
  return `${location.origin}${location.pathname}#mitmachen/seats/checkin/${token}`;
}

/** Klickposition relativ zur Fläche (0 bis 1). */
export function relativePosition(clientX: number, clientY: number, rect: Pick<DOMRect, "left" | "top" | "width" | "height">) {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return { x: clamp((clientX - rect.left) / rect.width), y: clamp((clientY - rect.top) / rect.height) };
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("upload_fehlgeschlagen"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Verkleinert den Raumplan im Browser und speichert ihn neu (WebP, sonst JPEG). Das entfernt auch
 * Metadaten wie den Aufnahmeort aus Handyfotos. Wird kleiner, bis er unter das Limit passt.
 */
async function shrinkImage(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("bildformat_nicht_erlaubt"));
      element.src = url;
    });
    let scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("upload_fehlgeschlagen");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const quality = attempt < 2 ? 0.85 : 0.75;
      let blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));
      // Browser ohne WebP-Encoder liefern PNG; dann JPEG.
      if (!blob || blob.type !== "image/webp") blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= MAX_UPLOAD_BYTES) return blob;
      scale *= 0.75;
    }
    throw new Error("bild_zu_gross");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function createModule(host: ModuleClientHost) {
  const { t, api } = host;
  const errorText = (caught: unknown) => {
    const code = caught instanceof Error ? caught.message : "request_failed";
    const text = t(`error.${code}`);
    return text === `error.${code}` ? code : text;
  };
  const formatTime = (value: string) =>
    new Date(value).toLocaleString(host.locale, { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  // ---------- QR-Code ----------

  function QrCode({ text, size = 240 }: { text: string; size?: number }) {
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
        aria-label={t("qr.alt")}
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

  /** Druckansicht in neuem Fenster; Texte nur per textContent, nie als HTML. */
  function printQr(eventName: string, url: string, svgElement: SVGSVGElement | null) {
    const popup = window.open("", "_blank", "width=700,height=900");
    if (!popup || !svgElement) return;
    const doc = popup.document;
    doc.title = t("qr.printTitle", { event: eventName });
    const style = doc.createElement("style");
    style.textContent =
      "body{font-family:system-ui,sans-serif;text-align:center;padding:40px}svg{width:70vmin;height:70vmin}h1{font-size:32px;margin:0 0 8px}p{font-size:18px;color:#333}";
    doc.head.append(style);
    const heading = doc.createElement("h1");
    heading.textContent = eventName;
    const lead = doc.createElement("p");
    lead.textContent = t("qr.printLead");
    const hint = doc.createElement("p");
    hint.textContent = t("qr.printHint");
    doc.body.append(heading, lead, svgElement.cloneNode(true), hint);
    popup.focus();
    popup.print();
  }

  function CheckinQr({ eventId, eventName }: { eventId: string; eventName: string }) {
    const [token, setToken] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [copied, setCopied] = useState(false);
    const holder = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
      setToken(null);
      api<{ token: string }>(`/events/${encodeURIComponent(eventId)}/checkin-token`)
        .then((result) => setToken(result.token))
        .catch((caught) => setError(errorText(caught)));
    }, [eventId]);

    const renew = async () => {
      if (!window.confirm(t("qr.renewConfirm"))) return;
      try {
        const result = await api<{ token: string }>(`/events/${encodeURIComponent(eventId)}/checkin-token`, { method: "POST", body: "{}" });
        setToken(result.token);
      } catch (caught) {
        setError(errorText(caught));
      }
    };

    if (error) return <p className="error">{error}</p>;
    if (!token) return <p className="muted">…</p>;
    const url = checkinUrl(token);
    return (
      <div style={{ display: "grid", gap: 8, justifyItems: "start" }}>
        <div ref={holder}>
          <QrCode text={url} />
        </div>
        <p className="muted">{t("qr.hint")}</p>
        <div className="device-actions">
          <button type="button" onClick={() => printQr(eventName, url, holder.current?.querySelector("svg") ?? null)}>
            {t("qr.print")}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              void navigator.clipboard?.writeText(url).then(() => setCopied(true));
            }}
          >
            {copied ? t("qr.copied") : t("qr.copy")}
          </button>
          <button type="button" className="secondary" onClick={() => void renew()}>
            {t("qr.renew")}
          </button>
        </div>
      </div>
    );
  }

  // ---------- Check-in nach dem Scannen ----------

  function CheckinPage({ token }: { token: string }) {
    const [state, setState] = useState<CheckinState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
      api<CheckinState>("/checkin/preview", { method: "POST", body: JSON.stringify({ token }) })
        .then(setState)
        .catch((caught) => setError(errorText(caught)));
    }, [token]);

    const checkIn = async () => {
      setBusy(true);
      setError(null);
      try {
        setState(await api<CheckinState>("/checkin", { method: "POST", body: JSON.stringify({ token }) }));
      } catch (caught) {
        setError(errorText(caught));
      } finally {
        setBusy(false);
      }
    };

    return (
      <section style={{ display: "grid", gap: 12, maxWidth: 520 }}>
        <h2>{t("checkin.title")}</h2>
        {error ? <p className="error">{error}</p> : null}
        {!state && !error ? <p className="muted">…</p> : null}
        {state ? (
          <>
            <p>
              <strong>{state.event.name}</strong>
            </p>
            {state.checkedIn ? (
              <p role="status" className="notice">
                {state.already === false ? t("checkin.done") : t("checkin.already", { time: state.checkedInAt ? formatTime(state.checkedInAt) : "" })}
                {state.seatLabel ? ` ${t("checkin.seat", { seat: state.seatLabel })}` : ""}
              </p>
            ) : state.event.status === "ended" ? (
              <p className="muted">{t("checkin.ended")}</p>
            ) : !state.checkinOpen ? (
              <p className="muted">{t("checkin.notOpen")}</p>
            ) : !state.joined ? (
              <p className="muted">
                {t("checkin.notJoined")}{" "}
                <a className="text-link" href="#main-events">
                  {t("checkin.toEvents")}
                </a>
              </p>
            ) : (
              <button type="button" disabled={busy} onClick={() => void checkIn()} style={{ fontSize: "1.2em", padding: "12px 24px" }}>
                {t("checkin.button")}
              </button>
            )}
            <a className="text-link" href={`#mitmachen/seats/event/${encodeURIComponent(state.event.id)}`}>
              {state.seatLabel ? t("checkin.toPlan") : t("checkin.pickSeat")}
            </a>
          </>
        ) : null}
      </section>
    );
  }

  // ---------- Plan ----------

  type Mode = { kind: "view" } | { kind: "edit" } | { kind: "move"; seatId: string };

  function seatColors(seat: Seat, mine: boolean) {
    if (mine) return { background: "var(--accent, #2563eb)", color: "#fff", border: "2px solid #fff" };
    if (seat.occupant) return { background: "#6b7280", color: "#fff", border: "2px solid #fff" };
    if (seat.locked) return { background: "#fff", color: "#6b7280", border: "2px dashed #6b7280" };
    return { background: "#fff", color: "#15803d", border: "2px solid #15803d" };
  }

  function PlanView({
    data,
    mode,
    selectedId,
    onSelect,
    onPlace
  }: {
    data: Overview;
    mode: Mode;
    selectedId: string | null;
    onSelect: (seatId: string) => void;
    onPlace: (position: { x: number; y: number }) => void;
  }) {
    const area = useRef<HTMLDivElement | null>(null);
    const placing = mode.kind === "edit" || mode.kind === "move";

    const click = (event: MouseEvent<HTMLDivElement>) => {
      if (!placing || !area.current || event.target !== event.currentTarget) return;
      onPlace(relativePosition(event.clientX, event.clientY, area.current.getBoundingClientRect()));
    };

    return (
      <div
        style={{
          position: "relative",
          width: "100%",
          border: "1px solid var(--border, #d1d5db)",
          borderRadius: 8,
          overflow: "hidden",
          cursor: placing ? "crosshair" : "default",
          userSelect: "none",
          touchAction: "manipulation"
        }}
      >
        {data.image ? (
          <img
            src={`/api/m/seats/events/${encodeURIComponent(data.event.id)}/image?v=${encodeURIComponent(data.image.version)}`}
            alt={t("plan.imageAlt", { event: data.event.name })}
            draggable={false}
            style={{ display: "block", width: "100%", height: "auto", pointerEvents: "none" }}
          />
        ) : (
          <div
            aria-hidden="true"
            style={{
              aspectRatio: "16 / 10",
              backgroundColor: "#f8fafc",
              backgroundImage: "linear-gradient(#e5e7eb 1px, transparent 1px), linear-gradient(90deg, #e5e7eb 1px, transparent 1px)",
              backgroundSize: "5% 8%",
              pointerEvents: "none"
            }}
          />
        )}
        {/* Klickfläche über dem Bild: hier landen Klicks zum Setzen und Verschieben. */}
        <div
          ref={area}
          data-testid="seats-area"
          onClick={click}
          style={{ position: "absolute", inset: 0 }}
          aria-label={placing ? t("plan.placeHint") : undefined}
        >
          {data.seats.map((seat) => {
            const mine = seat.id === data.me.seatId;
            const selected = seat.id === selectedId;
            const title = [
              t("seat.name", { seat: seat.label }),
              seat.occupant ? nameOf(seat.occupant) : seat.locked ? t("seat.locked") : t("seat.free"),
              seat.checkedIn ? t("seat.checkedIn") : ""
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <button
                key={seat.id}
                type="button"
                title={title}
                aria-label={title}
                aria-pressed={selected}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(seat.id);
                }}
                style={{
                  position: "absolute",
                  left: `${seat.x * 100}%`,
                  top: `${seat.y * 100}%`,
                  transform: "translate(-50%, -50%)",
                  minWidth: 30,
                  height: 30,
                  padding: "0 4px",
                  borderRadius: 15,
                  fontSize: 12,
                  fontWeight: 700,
                  lineHeight: "26px",
                  boxShadow: selected ? "0 0 0 3px #f59e0b" : "0 1px 3px rgba(0,0,0,.35)",
                  ...seatColors(seat, mine)
                }}
              >
                {seat.checkedIn ? "✓" : ""}
                {seat.label}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  function SeatPanel({
    data,
    seat,
    run,
    onMove,
    onClose
  }: {
    data: Overview;
    seat: Seat;
    run: (path: string, init?: RequestInit) => Promise<boolean>;
    onMove: () => void;
    onClose: () => void;
  }) {
    const [label, setLabel] = useState(seat.label);
    useEffect(() => setLabel(seat.label), [seat.id, seat.label]);
    const mine = seat.id === data.me.seatId;
    const free = !seat.occupant;
    const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
    const eventPath = `/events/${encodeURIComponent(data.event.id)}`;
    const seatPath = `/seats/${encodeURIComponent(seat.id)}`;
    const canTake = !data.ended && data.me.joined && free && (data.manage || (data.selfSelect && !seat.locked));

    const rename = (event: FormEvent) => {
      event.preventDefault();
      if (label.trim() && label.trim() !== seat.label) void run(seatPath, json("PATCH", { label: label.trim() }));
    };

    return (
      <section className="page-card" aria-label={t("seat.name", { seat: seat.label })} style={{ display: "grid", gap: 8 }}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>{t("seat.name", { seat: seat.label })}</h3>
          <button type="button" className="secondary" onClick={onClose}>
            {t("seat.close")}
          </button>
        </header>
        <p className="muted">
          {seat.occupant ? nameOf(seat.occupant) : seat.locked ? t("seat.locked") : t("seat.free")}
          {seat.checkedIn ? ` · ${t("seat.checkedIn")}` : ""}
        </p>
        <div className="device-actions">
          {canTake ? (
            <button type="button" onClick={() => void run(`${eventPath}/my-seat`, json("PUT", { seatId: seat.id }))}>
              {data.me.seatId ? t("seat.switch") : t("seat.take")}
            </button>
          ) : null}
          {mine && !data.ended && (data.selfSelect || data.manage) ? (
            <button type="button" className="secondary" onClick={() => void run(`${eventPath}/my-seat`, json("PUT", { seatId: null }))}>
              {t("seat.leave")}
            </button>
          ) : null}
        </div>
        {!data.me.joined && !data.ended && free && !seat.locked ? <p className="muted">{t("seat.joinFirst")}</p> : null}
        {data.manage && !data.ended ? (
          <div style={{ display: "grid", gap: 8, borderTop: "1px solid var(--border, #e5e7eb)", paddingTop: 8 }}>
            <label>
              {t("seat.occupant")}
              <select
                value={seat.occupant?.id ?? ""}
                onChange={(event) => void run(`${seatPath}/occupant`, json("PUT", { userId: event.target.value || null }))}
              >
                <option value="">{t("seat.nobody")}</option>
                {data.participants.map((person) => (
                  <option key={person.id} value={person.id}>
                    {nameOf(person)}
                    {person.seatLabel && person.seatId !== seat.id ? ` (${t("seat.name", { seat: person.seatLabel })})` : ""}
                  </option>
                ))}
              </select>
            </label>
            <form onSubmit={rename} className="device-actions">
              <label>
                {t("seat.label")}
                <input value={label} maxLength={20} onChange={(event) => setLabel(event.target.value)} style={{ width: "6em" }} />
              </label>
              <button type="submit" className="secondary">
                {t("seat.rename")}
              </button>
            </form>
            <div className="device-actions">
              <button type="button" className="secondary" onClick={onMove}>
                {t("seat.move")}
              </button>
              <button type="button" className="secondary" onClick={() => void run(seatPath, json("PATCH", { locked: !seat.locked }))}>
                {seat.locked ? t("seat.unlock") : t("seat.lock")}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  if (window.confirm(t("seat.deleteConfirm", { seat: seat.label }))) void run(seatPath, { method: "DELETE" }).then((ok) => ok && onClose());
                }}
              >
                {t("seat.delete")}
              </button>
            </div>
          </div>
        ) : null}
      </section>
    );
  }

  function ManagePanel({ data, run }: { data: Overview; run: (path: string, init?: RequestInit) => Promise<boolean> }) {
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState<string | null>(null);
    const eventPath = `/events/${encodeURIComponent(data.event.id)}`;

    const upload = async (file: File | undefined) => {
      if (!file) return;
      setUploading(true);
      setUploadError(null);
      try {
        const blob = await shrinkImage(file);
        const ok = await run(`${eventPath}/image`, { method: "PUT", body: JSON.stringify({ data: await blobToBase64(blob) }) });
        if (!ok) return;
      } catch (caught) {
        setUploadError(errorText(caught));
      } finally {
        setUploading(false);
      }
    };

    return (
      <section style={{ display: "grid", gap: 16 }}>
        {!data.ended ? (
          <div style={{ display: "grid", gap: 8 }}>
            <h3>{t("manage.plan")}</h3>
            <label>
              {data.image ? t("manage.replaceImage") : t("manage.uploadImage")}
              <input type="file" accept="image/png,image/jpeg,image/webp" disabled={uploading} onChange={(event) => void upload(event.target.files?.[0])} />
            </label>
            {uploading ? <p className="muted">{t("manage.uploading")}</p> : null}
            {uploadError ? <p className="error">{uploadError}</p> : null}
            {data.image ? (
              <div>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    if (window.confirm(t("manage.removeImageConfirm"))) void run(`${eventPath}/image`, { method: "DELETE" });
                  }}
                >
                  {t("manage.removeImage")}
                </button>
              </div>
            ) : null}
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={data.selfSelect}
                onChange={(event) => void run(`${eventPath}/settings`, { method: "PUT", body: JSON.stringify({ selfSelect: event.target.checked }) })}
              />
              {t("manage.selfSelect")}
            </label>
          </div>
        ) : null}

        <div style={{ display: "grid", gap: 8 }}>
          <h3>{t("manage.qr")}</h3>
          <CheckinQr eventId={data.event.id} eventName={data.event.name} />
        </div>

        <div style={{ display: "grid", gap: 8 }}>
          <h3>{t("manage.participants", { checkedIn: data.counts.checkedIn, joined: data.counts.joined })}</h3>
          {data.participants.length === 0 ? <p className="muted">{t("manage.noParticipants")}</p> : null}
          <ul className="device-list">
            {data.participants.map((person) => (
              <li key={person.id} className="device-row" style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
                <span>
                  <strong>{nameOf(person)}</strong>
                  <span className="muted">
                    {" · "}
                    {person.seatLabel ? t("seat.name", { seat: person.seatLabel }) : t("manage.noSeat")}
                    {" · "}
                    {person.checkedIn && person.checkedInAt
                      ? t(person.method === "manual" ? "manage.checkedInManual" : "manage.checkedInQr", { time: formatTime(person.checkedInAt) })
                      : t("manage.notCheckedIn")}
                  </span>
                </span>
                {!data.ended ? (
                  <button
                    type="button"
                    className={person.checkedIn ? "secondary" : ""}
                    onClick={() =>
                      void run(`${eventPath}/checkins/${encodeURIComponent(person.id)}`, {
                        method: "PUT",
                        body: JSON.stringify({ checkedIn: !person.checkedIn })
                      })
                    }
                  >
                    {person.checkedIn ? t("manage.undoCheckin") : t("manage.checkin")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  function PlanPage({ initialEventId }: { initialEventId: string | null }) {
    const [events, setEvents] = useState<EventChoice[] | null>(null);
    const [eventId, setEventId] = useState("");
    const [data, setData] = useState<Overview | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [mode, setMode] = useState<Mode>({ kind: "view" });
    const [selectedId, setSelectedId] = useState<string | null>(null);

    useEffect(() => {
      api<{ currentId: string | null; events: EventChoice[] }>("/events")
        .then((result) => {
          setEvents(result.events);
          const first =
            result.events.find((event) => event.id === initialEventId) ??
            result.events.find((event) => event.id === result.currentId) ?? result.events.find((event) => event.status !== "ended") ?? result.events[0];
          if (first) setEventId(first.id);
        })
        .catch((caught) => setError(errorText(caught)));
    }, []);

    const load = useCallback(() => {
      if (!eventId) return;
      api<Overview>(`/events/${encodeURIComponent(eventId)}`)
        .then(setData)
        .catch((caught) => setError(errorText(caught)));
    }, [eventId]);

    useEffect(() => {
      setData(null);
      setMode({ kind: "view" });
      setSelectedId(null);
      load();
      return host.onRealtime("seats_changed", (payload) => {
        const changedId = (payload as { mainEventId?: string | null } | undefined)?.mainEventId;
        if (!changedId || changedId === eventId) load();
      });
    }, [load, eventId]);

    const run = async (path: string, init?: RequestInit) => {
      setError(null);
      try {
        const next = await api<Overview>(path, init);
        if (next && typeof next === "object" && "seats" in next) setData(next);
        else load();
        return true;
      } catch (caught) {
        setError(errorText(caught));
        return false;
      }
    };

    const place = (position: { x: number; y: number }) => {
      if (!data) return;
      if (mode.kind === "move") {
        void run(`/seats/${encodeURIComponent(mode.seatId)}`, { method: "PATCH", body: JSON.stringify(position) });
        setMode({ kind: "edit" });
        return;
      }
      void run(`/events/${encodeURIComponent(data.event.id)}/seats`, { method: "POST", body: JSON.stringify(position) });
    };

    if (events && events.length === 0) return <p className="muted">{t("page.noEvents")}</p>;
    const selected = data?.seats.find((seat) => seat.id === selectedId) ?? null;
    const canEdit = Boolean(data?.manage && !data.ended);

    return (
      <section style={{ display: "grid", gap: 12, minWidth: 0 }}>
        {events ? (
          <label>
            {t("page.event")}
            <select value={eventId} onChange={(event) => setEventId(event.target.value)}>
              {events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                  {event.status === "ended" ? ` (${t("page.ended")})` : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {!data ? <p className="muted">…</p> : null}
        {data ? (
          <>
            <p className="muted" role="status">
              {data.me.checkedIn ? `${t("me.checkedIn")} · ` : ""}
              {data.me.seatLabel
                ? t("me.seat", { seat: data.me.seatLabel })
                : data.ended
                  ? t("page.readOnly")
                  : !data.me.joined
                    ? t("me.notJoined")
                    : data.me.canPick
                      ? t("me.pick")
                      : t("me.assigned")}
              {" · "}
              {t("page.counts", { checkedIn: data.counts.checkedIn, joined: data.counts.joined, seats: data.counts.seats })}
            </p>
            {canEdit ? (
              <div className="device-actions" role="toolbar" aria-label={t("edit.toolbar")}>
                <button
                  type="button"
                  className={mode.kind === "view" ? "secondary" : ""}
                  aria-pressed={mode.kind !== "view"}
                  onClick={() => setMode(mode.kind === "view" ? { kind: "edit" } : { kind: "view" })}
                >
                  {mode.kind === "view" ? t("edit.start") : t("edit.stop")}
                </button>
                {mode.kind === "edit" ? <span className="muted">{t("edit.hint")}</span> : null}
                {mode.kind === "move" ? <span className="muted">{t("edit.moveHint")}</span> : null}
              </div>
            ) : null}
            {data.seats.length === 0 && !canEdit ? <p className="muted">{t("plan.empty")}</p> : null}
            {data.seats.length > 0 || canEdit ? (
              <PlanView data={data} mode={mode} selectedId={selectedId} onSelect={(id) => setSelectedId(id === selectedId ? null : id)} onPlace={place} />
            ) : null}
            {selected ? (
              <SeatPanel
                data={data}
                seat={selected}
                run={run}
                onMove={() => setMode({ kind: "move", seatId: selected.id })}
                onClose={() => setSelectedId(null)}
              />
            ) : null}
            {data.seats.length > 0 ? (
              <details>
                <summary>{t("list.title")}</summary>
                <ul className="device-list">
                  {data.seats.map((seat) => (
                    <li key={seat.id} className="device-row">
                      <button type="button" className="button-link" onClick={() => setSelectedId(seat.id)}>
                        {t("seat.name", { seat: seat.label })}
                      </button>{" "}
                      <span className="muted">
                        {seat.occupant ? nameOf(seat.occupant) : seat.locked ? t("seat.locked") : t("seat.free")}
                        {seat.checkedIn ? ` · ${t("seat.checkedIn")}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {data.manage ? <ManagePanel data={data} run={run} /> : null}
          </>
        ) : null}
      </section>
    );
  }

  function Page({ subPath }: ModulePageProps) {
    const match = /^checkin\/([A-Za-z0-9_-]{20,100})$/.exec(subPath);
    if (match) return <CheckinPage token={match[1]} />;
    const eventMatch = /^event\/([^/]{1,64})$/.exec(subPath);
    return <PlanPage key={eventMatch?.[1] ?? ""} initialEventId={eventMatch ? decodeURIComponent(eventMatch[1]) : null} />;
  }

  /** Zeile in der Event-Karte: eigener Platz und Check-in, oder Hinweis zur Platzwahl. */
  function EventNotice({ mainEventId, myParticipation }: ModuleEventNoticeProps) {
    const [info, setInfo] = useState<{ hasSeats: boolean; seatLabel: string | null; checkedIn: boolean; canPick: boolean } | null>(null);
    useEffect(() => {
      if (myParticipation !== "joined") return;
      const load = () =>
        api<typeof info>(`/events/${encodeURIComponent(mainEventId)}/me`)
          .then(setInfo)
          .catch(() => setInfo(null));
      load();
      return host.onRealtime("seats_changed", (payload) => {
        const changedId = (payload as { mainEventId?: string | null } | undefined)?.mainEventId;
        if (!changedId || changedId === mainEventId) load();
      });
    }, [mainEventId, myParticipation]);
    if (myParticipation !== "joined" || !info || !info.hasSeats) return null;
    const parts = [
      info.seatLabel ? t("me.seat", { seat: info.seatLabel }) : info.canPick ? t("notice.pick") : null,
      info.checkedIn ? t("me.checkedIn") : null
    ].filter(Boolean);
    if (parts.length === 0) return null;
    return (
      <a className="text-link" href={`#mitmachen/seats/event/${encodeURIComponent(mainEventId)}`}>
        {parts.join(" · ")}
      </a>
    );
  }

  return { Page, EventNotice };
}
