import { randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import type { ModuleContext, ModuleUser } from "@matchdesk/module-sdk";

/*
 * Sitzplan und Check-in pro Event.
 * - Plan: Raumplan-Bild (PNG, JPEG, WebP) mit Plätzen darauf (x, y relativ von 0 bis 1).
 * - Zugesagte Teilnehmer wählen selbst einen freien Platz, solange die freie Wahl an ist.
 *   Verwalter (seats.manage) setzen, verschieben, sperren und belegen Plätze.
 * - Check-in: Am Eingang hängt ein QR-Code mit einem geheimen Link je Event. Wer ihn angemeldet
 *   öffnet und zugesagt hat, checkt mit einem Tipp ein. Verwalter checken auch von Hand ein.
 * Nach dem Eventende ist alles nur noch lesbar.
 */

/**
 * Der Kern nimmt JSON bis 1 MB an; als Base64 passen damit gut 700 KB Bild hinein. Der Browser
 * verkleinert den Raumplan vorher (und entfernt dabei Metadaten wie GPS-Daten aus Fotos).
 */
export const MAX_IMAGE_BYTES = 700 * 1024;
export const MAX_SEATS = 500;
/** Check-in per QR öffnet so lange vor dem geplanten Start, falls die Orga das Event noch nicht gestartet hat. */
export const CHECKIN_EARLY_MS = 12 * 60 * 60 * 1000;

type EventRow = { id: string; name: string; status: string; visibility?: string; planned_start_at?: string | null };
type PlanRow = {
  main_event_id: string;
  image_type: string | null;
  has_image: number;
  image_updated_at: string | null;
  self_select: number;
  checkin_token: string | null;
  updated_at: string;
};
type SeatRow = {
  id: string;
  main_event_id: string;
  label: string;
  x: number;
  y: number;
  locked: number;
  user_id: string | null;
  assigned_at: string | null;
  created_at: string;
};
type CheckinRow = { main_event_id: string; user_id: string; method: "qr" | "manual"; checked_in_by: string | null; checked_in_at: string };
type UserRow = { id: string; username: string; display_name: string | null };

const coordinate = z.number().finite().min(0).max(1);
const label = z.string().trim().min(1).max(20);
const seatInput = z.object({ label: label.optional(), x: coordinate, y: coordinate });
const seatUpdate = z.object({ label: label.optional(), x: coordinate.optional(), y: coordinate.optional(), locked: z.boolean().optional() });
const occupantInput = z.object({ userId: z.string().min(1).max(64).nullable() });
const mySeatInput = z.object({ seatId: z.string().min(1).max(64).nullable() });
const planSettingsInput = z.object({ selfSelect: z.boolean() });
const checkinInput = z.object({ checkedIn: z.boolean() });
// 32 Byte base64url = 43 Zeichen; etwas Spielraum, aber keine beliebig langen Eingaben.
const imageInput = z.object({ data: z.string().max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]*={0,2}$/) });
const tokenInput = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/) });

const now = () => new Date().toISOString();
const newToken = () => randomBytes(32).toString("base64url");

/** Erkennt das Bildformat an den ersten Bytes; Content-Type des Browsers zählt nicht. */
export function sniffImage(buffer: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 12 && buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Nächste freie Platznummer (1, 2, 3 …) für Plätze ohne eigenen Namen. */
function nextLabel(existing: string[]) {
  const used = new Set(existing);
  let n = existing.length + 1;
  for (let candidate = 1; candidate <= existing.length + 1; candidate += 1) {
    if (!used.has(String(candidate))) {
      n = candidate;
      break;
    }
  }
  return String(n);
}

export function register(ctx: ModuleContext) {
  const fail = (response: Response, status: number, error: string) => void response.status(status).json({ error });
  // Mit Event-ID (zufällige UUID), damit nur Seiten und Event-Karten dieses Events neu laden.
  const changed = (mainEventId: string | null) => ctx.realtime.broadcast("seats_changed", { mainEventId });

  // Ältere Kerne (oder die Testhilfe) ohne private Events oder Teilnehmerliste erkennen.
  const hasTable = (name: string) => Boolean(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const eventColumns = new Set((ctx.db.prepare("PRAGMA table_info(main_events)").all() as Array<{ name: string }>).map((row) => row.name));
  const hasVisibility = eventColumns.has("visibility");
  const hasInvites = hasTable("main_event_invites");
  const hasParticipants = hasTable("main_event_participants");
  const hasPlannedStart = eventColumns.has("planned_start_at");
  const selectEvent = `SELECT id, name, status${hasVisibility ? ", visibility" : ""}${hasPlannedStart ? ", planned_start_at" : ""} FROM main_events`;

  /**
   * Selbst-Check-in nur, solange das Event läuft oder in den 12 Stunden vor dem geplanten Start.
   * So checkt niemand Tage vorher von zu Hause ein, wenn der Link im Gruppenchat landet.
   */
  function checkinOpen(event: EventRow) {
    if (event.status === "running") return true;
    if (event.status !== "planned" || !event.planned_start_at) return false;
    const start = Date.parse(event.planned_start_at);
    return Number.isFinite(start) && start - CHECKIN_EARLY_MS <= Date.now();
  }

  const eventOf = (id: string) => ctx.db.prepare(`${selectEvent} WHERE id = ?`).get(id) as EventRow | undefined;

  /** Wie im Kern: private Events sehen Eingeladene und wer Events verwalten darf. */
  function canSee(user: ModuleUser, event: EventRow) {
    if (event.visibility !== "private") return true;
    if (ctx.can(user, "main_events.manage", { mainEventId: event.id })) return true;
    if (!hasInvites) return false;
    return Boolean(ctx.db.prepare("SELECT 1 FROM main_event_invites WHERE main_event_id = ? AND user_id = ?").get(event.id, user.id));
  }
  const canManage = (user: ModuleUser, eventId: string) => ctx.can(user, "seats.manage", { mainEventId: eventId });
  const isJoined = (eventId: string, userId: string) => ctx.events.participantStatus(eventId, userId) === "joined";

  function joinedUsers(eventId: string): UserRow[] {
    if (!hasParticipants) return [];
    return ctx.db
      .prepare(
        `SELECT u.id, u.username, u.display_name FROM main_event_participants p JOIN users u ON u.id = p.user_id
         WHERE p.main_event_id = ? AND p.status = 'joined' AND u.deleted_at IS NULL
         ORDER BY COALESCE(u.display_name, u.username) COLLATE NOCASE`
      )
      .all(eventId) as UserRow[];
  }

  /** Wer nicht mehr zugesagt hat, gibt seinen Platz frei (der Kern meldet Absagen nicht an Module). */
  function releaseStale(eventId: string) {
    if (!hasParticipants) return;
    ctx.db
      .prepare(
        `UPDATE seats_seats SET user_id = NULL, assigned_at = NULL
         WHERE main_event_id = ? AND user_id IS NOT NULL
           AND user_id NOT IN (SELECT user_id FROM main_event_participants WHERE main_event_id = ? AND status = 'joined')`
      )
      .run(eventId, eventId);
  }

  /** Plan ohne die Bilddaten selbst (die liest nur die Bild-Route). */
  const planOf = (eventId: string) =>
    ctx.db
      .prepare(
        `SELECT main_event_id, image_type, image_data IS NOT NULL AS has_image, image_updated_at, self_select, checkin_token, updated_at
         FROM seats_plans WHERE main_event_id = ?`
      )
      .get(eventId) as PlanRow | undefined;

  /** Plan anlegen, falls es noch keinen gibt (Standard: freie Platzwahl an, noch kein QR-Geheimnis). */
  function ensurePlan(eventId: string) {
    ctx.db
      .prepare("INSERT INTO seats_plans (main_event_id, self_select, updated_at) VALUES (?, 1, ?) ON CONFLICT (main_event_id) DO NOTHING")
      .run(eventId, now());
    return planOf(eventId) as PlanRow;
  }

  const seatOf = (id: string) => ctx.db.prepare("SELECT * FROM seats_seats WHERE id = ?").get(id) as SeatRow | undefined;
  const actor = (user: ModuleUser) => ({ id: user.id, username: user.username });

  /**
   * Gemeinsamer Einstieg: angemeldet, Recht seats.view, Event sichtbar. `write` prüft CSRF,
   * `manage` das Verwaltungsrecht für dieses Event, `open` dass das Event nicht beendet ist.
   */
  function enter(request: Request, response: Response, eventId: string, options: { write?: boolean; manage?: boolean; open?: boolean } = {}) {
    if (options.write && !ctx.requireWrite(request, response)) return null;
    const user = ctx.currentUser(request);
    if (!user) {
      fail(response, 401, "nicht_angemeldet");
      return null;
    }
    if (!ctx.can(user, "seats.view") && !canManage(user, eventId)) {
      fail(response, 403, "recht_fehlt");
      return null;
    }
    const event = eventOf(eventId);
    if (!event || !canSee(user, event)) {
      fail(response, 404, "event_nicht_gefunden");
      return null;
    }
    const manage = canManage(user, event.id);
    if (options.manage && !manage) {
      fail(response, 403, "recht_fehlt");
      return null;
    }
    if (options.open && event.status === "ended") {
      fail(response, 409, "event_beendet");
      return null;
    }
    return { user, event, manage };
  }

  /** Platz laden und dann wie `enter` für sein Event prüfen. */
  function enterSeat(request: Request, response: Response, options: { write?: boolean; manage?: boolean; open?: boolean } = {}) {
    const seat = seatOf(String(request.params.seatId));
    if (!seat) {
      // Erst CSRF prüfen, damit ein fremder Aufruf nicht erfährt, welche IDs es gibt.
      if (options.write && !ctx.requireWrite(request, response)) return null;
      fail(response, 404, "platz_nicht_gefunden");
      return null;
    }
    const entered = enter(request, response, seat.main_event_id, options);
    return entered ? { ...entered, seat } : null;
  }

  function overview(user: ModuleUser, event: EventRow, manage: boolean) {
    if (event.status !== "ended") releaseStale(event.id);
    const plan = planOf(event.id);
    const seats = ctx.db.prepare("SELECT * FROM seats_seats WHERE main_event_id = ? ORDER BY created_at, label").all(event.id) as SeatRow[];
    const checkins = ctx.db.prepare("SELECT * FROM seats_checkins WHERE main_event_id = ?").all(event.id) as CheckinRow[];
    const checkedIn = new Map(checkins.map((row) => [row.user_id, row]));
    const occupantIds = seats.map((seat) => seat.user_id).filter((id): id is string => Boolean(id));
    const people = new Map<string, UserRow>();
    if (occupantIds.length > 0) {
      const rows = ctx.db
        .prepare(`SELECT id, username, display_name FROM users WHERE deleted_at IS NULL AND id IN (${occupantIds.map(() => "?").join(",")})`)
        .all(...occupantIds) as UserRow[];
      for (const row of rows) people.set(row.id, row);
    }
    const person = (row: UserRow) => ({ id: row.id, username: row.username, displayName: row.display_name });
    const joined = joinedUsers(event.id);
    const mine = seats.find((seat) => seat.user_id === user.id) ?? null;
    const myCheckin = checkedIn.get(user.id);
    const ended = event.status === "ended";
    const selfSelect = Boolean(plan?.self_select ?? 1);
    const meJoined = isJoined(event.id, user.id);
    return {
      event: { id: event.id, name: event.name, status: event.status },
      manage,
      ended,
      selfSelect,
      image: plan?.has_image ? { type: plan.image_type, version: plan.image_updated_at } : null,
      seats: seats.map((seat) => {
        const occupant = seat.user_id ? people.get(seat.user_id) : undefined;
        return {
          id: seat.id,
          label: seat.label,
          x: seat.x,
          y: seat.y,
          locked: Boolean(seat.locked),
          occupant: occupant ? person(occupant) : null,
          checkedIn: Boolean(occupant && checkedIn.has(occupant.id))
        };
      }),
      me: {
        joined: meJoined,
        seatId: mine?.id ?? null,
        seatLabel: mine?.label ?? null,
        checkedIn: Boolean(myCheckin),
        checkedInAt: myCheckin?.checked_in_at ?? null,
        canPick: meJoined && selfSelect && !ended
      },
      counts: { joined: joined.length, checkedIn: joined.filter((row) => checkedIn.has(row.id)).length, seats: seats.length },
      // Wer wann eingecheckt hat und wer noch fehlt, sehen nur Verwalter.
      participants: manage
        ? joined.map((row) => {
            const checkin = checkedIn.get(row.id);
            const seat = seats.find((candidate) => candidate.user_id === row.id);
            return {
              ...person(row),
              seatId: seat?.id ?? null,
              seatLabel: seat?.label ?? null,
              checkedIn: Boolean(checkin),
              checkedInAt: checkin?.checked_in_at ?? null,
              method: checkin?.method ?? null
            };
          })
        : []
    };
  }

  const isUniqueError = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/.test(error.message);

  // ---------- Lesen ----------

  ctx.router.get("/events", (request, response) => {
    const user = ctx.currentUser(request);
    if (!user) return fail(response, 401, "nicht_angemeldet");
    const events = (ctx.db.prepare(`${selectEvent} ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, name`).all() as EventRow[])
      .filter((event) => canSee(user, event))
      .filter((event) => ctx.can(user, "seats.view") || canManage(user, event.id));
    if (events.length === 0 && !ctx.can(user, "seats.view")) return fail(response, 403, "recht_fehlt");
    const current = ctx.events.currentIdOf(user);
    response.json({
      currentId: current && events.some((event) => event.id === current) ? current : null,
      events: events.map((event) => ({ id: event.id, name: event.name, status: event.status, canManage: canManage(user, event.id) }))
    });
  });

  ctx.router.get("/events/:eventId", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId));
    if (!entered) return;
    response.json(overview(entered.user, entered.event, entered.manage));
  });

  /** Kurzinfo für die Event-Karte: eigener Platz und Check-in. */
  ctx.router.get("/events/:eventId/me", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId));
    if (!entered) return;
    const { user, event } = entered;
    if (event.status !== "ended") releaseStale(event.id);
    const plan = planOf(event.id);
    const seat = ctx.db.prepare("SELECT label FROM seats_seats WHERE main_event_id = ? AND user_id = ?").get(event.id, user.id) as
      | { label: string }
      | undefined;
    const seatCount = (ctx.db.prepare("SELECT COUNT(*) AS n FROM seats_seats WHERE main_event_id = ?").get(event.id) as { n: number }).n;
    const checkin = ctx.db.prepare("SELECT checked_in_at FROM seats_checkins WHERE main_event_id = ? AND user_id = ?").get(event.id, user.id);
    response.json({
      hasSeats: seatCount > 0,
      seatLabel: seat?.label ?? null,
      checkedIn: Boolean(checkin),
      canPick: isJoined(event.id, user.id) && Boolean(plan?.self_select ?? 1) && event.status !== "ended"
    });
  });

  ctx.router.get("/events/:eventId/image", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId));
    if (!entered) return;
    const plan = ctx.db.prepare("SELECT image_type, image_data FROM seats_plans WHERE main_event_id = ?").get(entered.event.id) as
      | { image_type: string | null; image_data: string | null }
      | undefined;
    if (!plan?.image_data || !plan.image_type || !sniffImage(Buffer.from(plan.image_data.slice(0, 24), "base64"))) {
      return fail(response, 404, "kein_bild");
    }
    response.setHeader("Content-Type", plan.image_type);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    response.setHeader("Cache-Control", "private, max-age=300");
    response.send(Buffer.from(plan.image_data, "base64"));
  });

  // ---------- Verwalten: Plan ----------

  ctx.router.put("/events/:eventId/image", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = imageInput.safeParse(request.body);
    if (!parsed.success) {
      const tooLong = typeof request.body?.data === "string" && request.body.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4;
      return fail(response, tooLong ? 413 : 400, tooLong ? "bild_zu_gross" : "ungueltige_eingabe");
    }
    const body = Buffer.from(parsed.data.data, "base64");
    if (body.length > MAX_IMAGE_BYTES) return fail(response, 413, "bild_zu_gross");
    const type = sniffImage(body);
    if (!type) return fail(response, 415, "bildformat_nicht_erlaubt");
    ensurePlan(entered.event.id);
    const at = now();
    ctx.db
      .prepare("UPDATE seats_plans SET image_type = ?, image_data = ?, image_updated_at = ?, updated_at = ? WHERE main_event_id = ?")
      .run(type, body.toString("base64"), at, at, entered.event.id);
    ctx.audit({
      actor: actor(entered.user),
      action: "image_uploaded",
      summary: `Raumplan für ${entered.event.name} hochgeladen`,
      entityId: entered.event.id,
      metadata: { type, bytes: body.length }
    });
    changed(entered.event.id);
    response.json(overview(entered.user, entered.event, true));
  });

  ctx.router.delete("/events/:eventId/image", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true, open: true });
    if (!entered) return;
    ctx.db
      .prepare("UPDATE seats_plans SET image_type = NULL, image_data = NULL, image_updated_at = NULL, updated_at = ? WHERE main_event_id = ?")
      .run(now(), entered.event.id);
    ctx.audit({ actor: actor(entered.user), action: "image_removed", summary: `Raumplan für ${entered.event.name} entfernt`, entityId: entered.event.id });
    changed(entered.event.id);
    response.json(overview(entered.user, entered.event, true));
  });

  ctx.router.put("/events/:eventId/settings", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = planSettingsInput.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    ensurePlan(entered.event.id);
    ctx.db.prepare("UPDATE seats_plans SET self_select = ?, updated_at = ? WHERE main_event_id = ?").run(parsed.data.selfSelect ? 1 : 0, now(), entered.event.id);
    changed(entered.event.id);
    response.json(overview(entered.user, entered.event, true));
  });

  // ---------- Verwalten: Plätze ----------

  ctx.router.post("/events/:eventId/seats", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = seatInput.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    const labels = (ctx.db.prepare("SELECT label FROM seats_seats WHERE main_event_id = ?").all(entered.event.id) as Array<{ label: string }>).map(
      (row) => row.label
    );
    if (labels.length >= MAX_SEATS) return fail(response, 409, "zu_viele_plaetze");
    const seatLabel = parsed.data.label ?? nextLabel(labels);
    ensurePlan(entered.event.id);
    try {
      ctx.db
        .prepare("INSERT INTO seats_seats (id, main_event_id, label, x, y, locked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)")
        .run(randomUUID(), entered.event.id, seatLabel, parsed.data.x, parsed.data.y, now());
    } catch (error) {
      if (isUniqueError(error)) return fail(response, 409, "platzname_vergeben");
      throw error;
    }
    changed(entered.event.id);
    response.status(201).json(overview(entered.user, entered.event, true));
  });

  ctx.router.patch("/seats/:seatId", (request, response) => {
    const entered = enterSeat(request, response, { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = seatUpdate.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    const { seat } = entered;
    const next = { ...parsed.data };
    try {
      ctx.db
        .prepare("UPDATE seats_seats SET label = ?, x = ?, y = ?, locked = ? WHERE id = ?")
        .run(next.label ?? seat.label, next.x ?? seat.x, next.y ?? seat.y, next.locked === undefined ? seat.locked : next.locked ? 1 : 0, seat.id);
    } catch (error) {
      if (isUniqueError(error)) return fail(response, 409, "platzname_vergeben");
      throw error;
    }
    changed(entered.event.id);
    response.json(overview(entered.user, entered.event, true));
  });

  ctx.router.delete("/seats/:seatId", (request, response) => {
    const entered = enterSeat(request, response, { write: true, manage: true, open: true });
    if (!entered) return;
    ctx.db.prepare("DELETE FROM seats_seats WHERE id = ?").run(entered.seat.id);
    changed(entered.event.id);
    response.json(overview(entered.user, entered.event, true));
  });

  /** Verwalter belegen einen Platz mit einem zugesagten Teilnehmer (oder räumen ihn). */
  ctx.router.put("/seats/:seatId/occupant", (request, response) => {
    const entered = enterSeat(request, response, { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = occupantInput.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    const { seat, event, user } = entered;
    const targetId = parsed.data.userId;
    let target: UserRow | undefined;
    if (targetId) {
      target = ctx.db.prepare("SELECT id, username, display_name FROM users WHERE id = ? AND deleted_at IS NULL").get(targetId) as UserRow | undefined;
      if (!target || !isJoined(event.id, target.id)) return fail(response, 409, "nicht_zugesagt");
    }
    releaseStale(event.id);
    ctx.db.transaction(() => {
      if (targetId) ctx.db.prepare("UPDATE seats_seats SET user_id = NULL, assigned_at = NULL WHERE main_event_id = ? AND user_id = ?").run(event.id, targetId);
      ctx.db.prepare("UPDATE seats_seats SET user_id = ?, assigned_at = ? WHERE id = ?").run(targetId, targetId ? now() : null, seat.id);
    })();
    ctx.audit({
      actor: actor(user),
      action: targetId ? "assigned" : "cleared",
      summary: targetId ? `Platz ${seat.label} an ${target?.username} vergeben (${event.name})` : `Platz ${seat.label} geräumt (${event.name})`,
      entityId: seat.id,
      metadata: { mainEventId: event.id, userId: targetId, previousUserId: seat.user_id }
    });
    changed(event.id);
    response.json(overview(user, event, true));
  });

  // ---------- Teilnehmer: eigener Platz ----------

  ctx.router.put("/events/:eventId/my-seat", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, open: true });
    if (!entered) return;
    const parsed = mySeatInput.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    const { user, event, manage } = entered;
    if (!isJoined(event.id, user.id)) return fail(response, 409, "nicht_zugesagt");
    releaseStale(event.id);
    const plan = planOf(event.id);
    // Freie Wahl aus: nur Verwalter dürfen noch selbst umsetzen.
    if (!(plan?.self_select ?? 1) && !manage) return fail(response, 403, "platzwahl_aus");
    const seatId = parsed.data.seatId;
    if (seatId) {
      const seat = seatOf(seatId);
      if (!seat || seat.main_event_id !== event.id) return fail(response, 404, "platz_nicht_gefunden");
      if (seat.locked && !manage) return fail(response, 409, "platz_gesperrt");
      if (seat.user_id && seat.user_id !== user.id) return fail(response, 409, "platz_belegt");
    }
    try {
      ctx.db.transaction(() => {
        ctx.db.prepare("UPDATE seats_seats SET user_id = NULL, assigned_at = NULL WHERE main_event_id = ? AND user_id = ?").run(event.id, user.id);
        if (seatId) {
          // Nur wenn noch frei: schützt vor zwei gleichzeitigen Klicks auf denselben Platz.
          const result = ctx.db
            .prepare("UPDATE seats_seats SET user_id = ?, assigned_at = ? WHERE id = ? AND user_id IS NULL")
            .run(user.id, now(), seatId);
          if (result.changes !== 1) throw new Error("platz_belegt");
        }
      })();
    } catch (error) {
      if (error instanceof Error && (error.message === "platz_belegt" || isUniqueError(error))) return fail(response, 409, "platz_belegt");
      throw error;
    }
    changed(event.id);
    response.json(overview(user, event, manage));
  });

  // ---------- Check-in ----------

  /** QR-Geheimnis des Events (wird beim ersten Abruf erzeugt). Nur Verwalter. */
  ctx.router.get("/events/:eventId/checkin-token", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { manage: true });
    if (!entered) return;
    let plan = ensurePlan(entered.event.id);
    if (!plan.checkin_token) {
      ctx.db.prepare("UPDATE seats_plans SET checkin_token = ?, updated_at = ? WHERE main_event_id = ? AND checkin_token IS NULL").run(newToken(), now(), entered.event.id);
      plan = planOf(entered.event.id) as PlanRow;
    }
    response.setHeader("Cache-Control", "no-store");
    response.json({ token: plan.checkin_token });
  });

  /** Neues QR-Geheimnis: alte Ausdrucke funktionieren danach nicht mehr. */
  ctx.router.post("/events/:eventId/checkin-token", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true });
    if (!entered) return;
    ensurePlan(entered.event.id);
    const token = newToken();
    ctx.db.prepare("UPDATE seats_plans SET checkin_token = ?, updated_at = ? WHERE main_event_id = ?").run(token, now(), entered.event.id);
    ctx.audit({ actor: actor(entered.user), action: "token_renewed", summary: `Check-in-QR für ${entered.event.name} erneuert`, entityId: entered.event.id });
    response.setHeader("Cache-Control", "no-store");
    response.json({ token });
  });

  /** Zum QR-Geheimnis das Event finden und wie üblich prüfen. */
  function enterByToken(request: Request, response: Response, write: boolean) {
    if (write && !ctx.requireWrite(request, response)) return null;
    const user = ctx.currentUser(request);
    if (!user) {
      fail(response, 401, "nicht_angemeldet");
      return null;
    }
    const parsed = tokenInput.safeParse(request.body);
    const plan = parsed.success
      ? (ctx.db.prepare("SELECT main_event_id FROM seats_plans WHERE checkin_token = ?").get(parsed.data.token) as { main_event_id: string } | undefined)
      : undefined;
    if (!plan) {
      fail(response, 404, "qr_ungueltig");
      return null;
    }
    // CSRF ist oben schon geprüft.
    return enter(request, response, plan.main_event_id);
  }

  function checkinState(user: ModuleUser, event: EventRow) {
    const checkin = ctx.db.prepare("SELECT checked_in_at FROM seats_checkins WHERE main_event_id = ? AND user_id = ?").get(event.id, user.id) as
      | { checked_in_at: string }
      | undefined;
    const seat = ctx.db.prepare("SELECT label FROM seats_seats WHERE main_event_id = ? AND user_id = ?").get(event.id, user.id) as
      | { label: string }
      | undefined;
    return {
      event: { id: event.id, name: event.name, status: event.status },
      joined: isJoined(event.id, user.id),
      checkinOpen: checkinOpen(event),
      checkedIn: Boolean(checkin),
      checkedInAt: checkin?.checked_in_at ?? null,
      seatLabel: seat?.label ?? null
    };
  }

  /** Vorschau nach dem Scannen: welches Event, schon eingecheckt? (POST, damit das Geheimnis nicht in Logs landet.) */
  ctx.router.post("/checkin/preview", (request, response) => {
    const entered = enterByToken(request, response, false);
    if (!entered) return;
    response.setHeader("Cache-Control", "no-store");
    response.json(checkinState(entered.user, entered.event));
  });

  ctx.router.post("/checkin", (request, response) => {
    const entered = enterByToken(request, response, true);
    if (!entered) return;
    const { user, event } = entered;
    if (event.status === "ended") return fail(response, 409, "event_beendet");
    if (!checkinOpen(event)) return fail(response, 409, "checkin_noch_nicht_offen");
    if (!isJoined(event.id, user.id)) return fail(response, 409, "nicht_zugesagt");
    const result = ctx.db
      .prepare(
        "INSERT INTO seats_checkins (main_event_id, user_id, method, checked_in_by, checked_in_at) VALUES (?, ?, 'qr', ?, ?) ON CONFLICT DO NOTHING"
      )
      .run(event.id, user.id, user.id, now());
    if (result.changes > 0) changed(event.id);
    response.setHeader("Cache-Control", "no-store");
    response.json({ ...checkinState(user, event), already: result.changes === 0 });
  });

  /** Verwalter checken von Hand ein oder nehmen den Check-in zurück. */
  ctx.router.put("/events/:eventId/checkins/:userId", (request, response) => {
    const entered = enter(request, response, String(request.params.eventId), { write: true, manage: true, open: true });
    if (!entered) return;
    const parsed = checkinInput.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, "ungueltige_eingabe");
    const { user, event } = entered;
    const target = ctx.db.prepare("SELECT id, username FROM users WHERE id = ? AND deleted_at IS NULL").get(String(request.params.userId)) as
      | { id: string; username: string }
      | undefined;
    if (!target) return fail(response, 404, "benutzer_nicht_gefunden");
    if (parsed.data.checkedIn) {
      if (!isJoined(event.id, target.id)) return fail(response, 409, "nicht_zugesagt");
      ctx.db
        .prepare(
          "INSERT INTO seats_checkins (main_event_id, user_id, method, checked_in_by, checked_in_at) VALUES (?, ?, 'manual', ?, ?) ON CONFLICT DO NOTHING"
        )
        .run(event.id, target.id, user.id, now());
    } else {
      ctx.db.prepare("DELETE FROM seats_checkins WHERE main_event_id = ? AND user_id = ?").run(event.id, target.id);
    }
    ctx.audit({
      actor: actor(user),
      action: parsed.data.checkedIn ? "checked_in" : "checkin_removed",
      summary: `${target.username} ${parsed.data.checkedIn ? "eingecheckt" : "Check-in zurückgenommen"} (${event.name})`,
      entityId: event.id,
      metadata: { userId: target.id }
    });
    changed(event.id);
    response.json(overview(user, event, true));
  });

  // Gelöschte Benutzer räumen ihre Plätze (Check-ins fallen über den Fremdschlüssel weg, falls die Zeile gelöscht wird).
  ctx.on("user.deleted", ({ userId }) => {
    ctx.db.prepare("UPDATE seats_seats SET user_id = NULL, assigned_at = NULL WHERE user_id = ?").run(userId);
    ctx.db.prepare("DELETE FROM seats_checkins WHERE user_id = ?").run(userId);
    changed(null);
  });
}
