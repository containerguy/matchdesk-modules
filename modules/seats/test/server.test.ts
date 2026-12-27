import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createTestModule, type TestModule } from "@matchdesk/module-sdk/testing";
import { MAX_IMAGE_BYTES, register, sniffImage } from "../src/server";

const moduleDir = path.resolve(import.meta.dirname, "..");
let module: TestModule | undefined;

afterEach(async () => {
  await module?.stop();
  module = undefined;
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

/** Event „lan“ (läuft), Anna und Max haben zugesagt, Max ist Manager (darf verwalten). */
async function start() {
  const mod = await createTestModule({
    moduleDir,
    register,
    users: [
      { username: "admin", role: "admin" },
      { username: "anna", role: "user", displayName: "Anna A." },
      { username: "ben", role: "user" },
      { username: "max", role: "manager" },
      { username: "orga", role: "user" }
    ]
  });
  mod.addEvent({ id: "lan", name: "LAN Winter", status: "running" });
  mod.join("anna", "lan");
  mod.join("max", "lan");
  module = mod;
  return mod;
}

const as = (mod: TestModule, user: string) => {
  const base = (method: "get" | "post" | "patch" | "put" | "delete", url: string) =>
    request(mod.app)[method](`/api/m/seats${url}`).set("x-test-user", user);
  return {
    get: (url: string) => base("get", url),
    post: (url: string, body: object = {}) => base("post", url).send(body),
    patch: (url: string, body: object) => base("patch", url).send(body),
    put: (url: string, body: object) => base("put", url).send(body),
    delete: (url: string) => base("delete", url),
    upload: (url: string, data: Buffer) => base("put", url).send({ data: data.toString("base64") })
  };
};

describe("Modul Sitzplan & Check-in", () => {
  it("erkennt Bildformate an den Bytes", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
    expect(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImage(Buffer.from("GIF89a"))).toBeNull();
  });

  it("lädt den Raumplan hoch und liefert ihn mit sicheren Kopfzeilen aus", async () => {
    const mod = await start();
    await as(mod, "anna").upload("/events/lan/image", PNG).expect(403);
    await as(mod, "max").upload("/events/lan/image", Buffer.from("<svg onload='alert(1)'/>")).expect(415);
    await as(mod, "max").upload("/events/lan/image", Buffer.from("<html>")).expect(415);
    await as(mod, "max").put("/events/lan/image", { data: "kein base64!" }).expect(400);
    await as(mod, "max").upload("/events/lan/image", Buffer.alloc(MAX_IMAGE_BYTES + 1, 0)).expect(413);
    const view = (await as(mod, "max").upload("/events/lan/image", PNG).expect(200)).body;
    expect(view.image).toEqual(expect.objectContaining({ type: "image/png" }));

    const image = await as(mod, "anna").get("/events/lan/image").buffer(true).expect(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.headers["x-content-type-options"]).toBe("nosniff");
    expect(image.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(Buffer.compare(image.body as Buffer, PNG)).toBe(0);
    expect(mod.audits.some((entry) => entry.action === "seats.image_uploaded")).toBe(true);

    await as(mod, "max").delete("/events/lan/image").expect(200);
    await as(mod, "anna").get("/events/lan/image").expect(404);
  });

  it("Verwalter setzen Plätze, Teilnehmer wählen selbst einen freien Platz", async () => {
    const mod = await start();
    await as(mod, "anna").post("/events/lan/seats", { x: 0.1, y: 0.2 }).expect(403);
    await as(mod, "max").post("/events/lan/seats", { x: 1.5, y: 0.2 }).expect(400);
    await as(mod, "max").post("/events/lan/seats", { x: 0.1, y: 0.2 }).expect(201);
    await as(mod, "max").post("/events/lan/seats", { x: 0.3, y: 0.2 }).expect(201);
    let view = (await as(mod, "max").post("/events/lan/seats", { x: 0.5, y: 0.2, label: "A3" }).expect(201)).body;
    expect(view.seats.map((seat: { label: string }) => seat.label)).toEqual(["1", "2", "A3"]);
    await as(mod, "max").post("/events/lan/seats", { x: 0.6, y: 0.2, label: "A3" }).expect(409);
    const [one, two, a3] = view.seats;

    // Nicht zugesagt: kein Platz.
    await as(mod, "ben").put("/events/lan/my-seat", { seatId: one.id }).expect(409);

    view = (await as(mod, "anna").put("/events/lan/my-seat", { seatId: one.id }).expect(200)).body;
    expect(view.me).toEqual(expect.objectContaining({ seatId: one.id, seatLabel: "1" }));
    expect(view.seats[0].occupant).toEqual({ id: "u-anna", username: "anna", displayName: "Anna A." });
    // Teilnehmerliste mit Check-in nur für Verwalter.
    expect(view.participants).toEqual([]);

    // Belegt ist belegt.
    await as(mod, "max").put("/events/lan/my-seat", { seatId: one.id }).expect(409);
    // Umsetzen gibt den alten Platz frei.
    view = (await as(mod, "anna").put("/events/lan/my-seat", { seatId: two.id }).expect(200)).body;
    expect(view.seats[0].occupant).toBeNull();
    expect(view.seats[1].occupant?.username).toBe("anna");

    // Gesperrter Platz: nur Verwalter.
    await as(mod, "max").patch(`/seats/${a3.id}`, { locked: true }).expect(200);
    await as(mod, "anna").put("/events/lan/my-seat", { seatId: a3.id }).expect(409);

    // Freie Wahl aus.
    await as(mod, "anna").put("/events/lan/settings", { selfSelect: false }).expect(403);
    view = (await as(mod, "max").put("/events/lan/settings", { selfSelect: false }).expect(200)).body;
    expect(view.selfSelect).toBe(false);
    await as(mod, "anna").put("/events/lan/my-seat", { seatId: one.id }).expect(403);
    expect((await as(mod, "anna").get("/events/lan").expect(200)).body.me.canPick).toBe(false);

    // Verwalter vergeben und räumen.
    await as(mod, "max").put(`/seats/${one.id}/occupant`, { userId: "u-ben" }).expect(409);
    view = (await as(mod, "max").put(`/seats/${one.id}/occupant`, { userId: "u-anna" }).expect(200)).body;
    expect(view.seats[0].occupant?.username).toBe("anna");
    expect(view.seats[1].occupant).toBeNull();
    expect(view.participants.find((entry: { username: string }) => entry.username === "anna").seatLabel).toBe("1");
    view = (await as(mod, "max").put(`/seats/${one.id}/occupant`, { userId: null }).expect(200)).body;
    expect(view.seats[0].occupant).toBeNull();

    // Löschen und Umbenennen.
    await as(mod, "anna").delete(`/seats/${two.id}`).expect(403);
    await as(mod, "max").patch(`/seats/${two.id}`, { label: "A3" }).expect(409);
    view = (await as(mod, "max").delete(`/seats/${two.id}`).expect(200)).body;
    expect(view.seats).toHaveLength(2);
    expect(mod.broadcasts.length).toBeGreaterThan(0);
    expect(mod.broadcasts.every((entry) => entry.event === "seats_changed" && JSON.stringify(entry.data) === '{"mainEventId":"lan"}')).toBe(true);
  });

  it("gibt den Platz frei, wenn jemand absagt", async () => {
    const mod = await start();
    const view = (await as(mod, "max").post("/events/lan/seats", { x: 0.1, y: 0.1 }).expect(201)).body;
    await as(mod, "anna").put("/events/lan/my-seat", { seatId: view.seats[0].id }).expect(200);
    mod.db.prepare("UPDATE main_event_participants SET status = 'declined' WHERE user_id = 'u-anna'").run();
    const after = (await as(mod, "max").get("/events/lan").expect(200)).body;
    expect(after.seats[0].occupant).toBeNull();
    await as(mod, "max").put("/events/lan/my-seat", { seatId: view.seats[0].id }).expect(200);
  });

  it("checkt per Eingangs-QR ein", async () => {
    const mod = await start();
    await as(mod, "anna").get("/events/lan/checkin-token").expect(403);
    const { token } = (await as(mod, "max").get("/events/lan/checkin-token").expect(200)).body;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Gleiches Geheimnis beim nächsten Abruf.
    expect((await as(mod, "max").get("/events/lan/checkin-token").expect(200)).body.token).toBe(token);

    await as(mod, "anna").post("/checkin/preview", { token: "falsch-falsch-falsch-falsch" }).expect(404);
    await as(mod, "anna").post("/checkin/preview", { token: "x" }).expect(404);
    await request(mod.app).post("/api/m/seats/checkin").send({ token }).expect(401);

    const preview = (await as(mod, "anna").post("/checkin/preview", { token }).expect(200)).body;
    expect(preview).toEqual(expect.objectContaining({ event: expect.objectContaining({ name: "LAN Winter" }), joined: true, checkedIn: false }));

    let result = (await as(mod, "anna").post("/checkin", { token }).expect(200)).body;
    expect(result).toEqual(expect.objectContaining({ checkedIn: true, already: false }));
    result = (await as(mod, "anna").post("/checkin", { token }).expect(200)).body;
    expect(result.already).toBe(true);

    // Nicht zugesagt: kein Check-in, aber Hinweis.
    expect((await as(mod, "ben").post("/checkin/preview", { token }).expect(200)).body.joined).toBe(false);
    await as(mod, "ben").post("/checkin", { token }).expect(409);

    const view = (await as(mod, "max").get("/events/lan").expect(200)).body;
    expect(view.counts).toEqual({ joined: 2, checkedIn: 1, seats: 0 });
    expect(view.participants.find((entry: { username: string }) => entry.username === "anna")).toEqual(
      expect.objectContaining({ checkedIn: true, method: "qr" })
    );

    // Neues Geheimnis: alter QR-Code ist ungültig.
    const renewed = (await as(mod, "max").post("/events/lan/checkin-token").expect(200)).body.token;
    expect(renewed).not.toBe(token);
    await as(mod, "max").post("/checkin", { token }).expect(404);
    await as(mod, "max").post("/checkin", { token: renewed }).expect(200);
    expect(mod.audits.some((entry) => entry.action === "seats.token_renewed")).toBe(true);
  });

  it("Selbst-Check-in erst ab Start oder 12 Stunden vor dem geplanten Beginn", async () => {
    const mod = await start();
    mod.db.prepare("UPDATE main_events SET status = 'planned', planned_start_at = NULL WHERE id = 'lan'").run();
    const { token } = (await as(mod, "max").get("/events/lan/checkin-token").expect(200)).body;
    expect((await as(mod, "anna").post("/checkin/preview", { token }).expect(200)).body.checkinOpen).toBe(false);
    await as(mod, "anna").post("/checkin", { token }).expect(409, { error: "checkin_noch_nicht_offen" });
    mod.db.prepare("UPDATE main_events SET planned_start_at = ? WHERE id = 'lan'").run(new Date(Date.now() + 3 * 86_400_000).toISOString());
    await as(mod, "anna").post("/checkin", { token }).expect(409);
    mod.db.prepare("UPDATE main_events SET planned_start_at = ? WHERE id = 'lan'").run(new Date(Date.now() + 2 * 3_600_000).toISOString());
    await as(mod, "anna").post("/checkin", { token }).expect(200);
    // Von Hand geht es immer, solange das Event nicht beendet ist.
    await as(mod, "max").put("/events/lan/checkins/u-max", { checkedIn: true }).expect(200);
  });

  it("Verwalter checken von Hand ein und nehmen den Check-in zurück", async () => {
    const mod = await start();
    await as(mod, "anna").put("/events/lan/checkins/u-max", { checkedIn: true }).expect(403);
    await as(mod, "max").put("/events/lan/checkins/u-ben", { checkedIn: true }).expect(409);
    let view = (await as(mod, "max").put("/events/lan/checkins/u-anna", { checkedIn: true }).expect(200)).body;
    expect(view.participants.find((entry: { username: string }) => entry.username === "anna")).toEqual(
      expect.objectContaining({ checkedIn: true, method: "manual" })
    );
    expect((await as(mod, "anna").get("/events/lan/me").expect(200)).body.checkedIn).toBe(true);
    view = (await as(mod, "max").put("/events/lan/checkins/u-anna", { checkedIn: false }).expect(200)).body;
    expect(view.counts.checkedIn).toBe(0);
  });

  it("Event-Vergabe von seats.manage gilt nur für dieses Event", async () => {
    const mod = await start();
    mod.addEvent({ id: "other", name: "Anderes", status: "planned" });
    mod.grant("orga", "seats.manage", "lan");
    await as(mod, "orga").post("/events/lan/seats", { x: 0.1, y: 0.1 }).expect(201);
    await as(mod, "orga").post("/events/other/seats", { x: 0.1, y: 0.1 }).expect(403);
    await as(mod, "orga").get("/events/other/checkin-token").expect(403);
    const events = (await as(mod, "orga").get("/events").expect(200)).body.events;
    expect(events.find((event: { id: string }) => event.id === "lan").canManage).toBe(true);
    expect(events.find((event: { id: string }) => event.id === "other").canManage).toBe(false);
  });

  it("private Events bleiben verborgen, beendete Events nur lesbar", async () => {
    const mod = await start();
    mod.addEvent({ id: "geheim", name: "Geheim", status: "running", visibility: "private" });
    await as(mod, "anna").get("/events/geheim").expect(404);
    await as(mod, "anna").get("/events/geheim/image").expect(404);
    expect((await as(mod, "anna").get("/events").expect(200)).body.events.map((event: { id: string }) => event.id)).not.toContain("geheim");
    const { token } = (await as(mod, "admin").get("/events/geheim/checkin-token").expect(200)).body;
    // Ein fremder QR-Code verrät kein privates Event.
    await as(mod, "anna").post("/checkin/preview", { token }).expect(404);
    mod.invite("anna", "geheim");
    await as(mod, "anna").get("/events/geheim").expect(200);

    const seat = (await as(mod, "max").post("/events/lan/seats", { x: 0.1, y: 0.1 }).expect(201)).body.seats[0];
    const lanToken = (await as(mod, "max").get("/events/lan/checkin-token").expect(200)).body.token;
    mod.db.prepare("UPDATE main_events SET status = 'ended' WHERE id = 'lan'").run();
    await as(mod, "anna").put("/events/lan/my-seat", { seatId: seat.id }).expect(409);
    await as(mod, "max").post("/events/lan/seats", { x: 0.2, y: 0.1 }).expect(409);
    await as(mod, "anna").post("/checkin", { token: lanToken }).expect(409);
    const view = (await as(mod, "anna").get("/events/lan").expect(200)).body;
    expect(view.ended).toBe(true);
    expect(view.me.canPick).toBe(false);
  });

  it("räumt Plätze und Check-ins gelöschter Benutzer", async () => {
    const handlers = new Map<string, (payload: unknown) => unknown>();
    const mod = await createTestModule({ moduleDir, register: () => undefined });
    mod.ctx.on = ((name: string, handler: (payload: unknown) => unknown) => void handlers.set(name, handler)) as typeof mod.ctx.on;
    register(mod.ctx);
    module = mod;
    mod.addEvent({ id: "lan", name: "LAN", status: "running" });
    mod.join("anna", "lan");
    const seat = (await as(mod, "max").post("/events/lan/seats", { x: 0.1, y: 0.1 }).expect(201)).body.seats[0];
    await as(mod, "anna").put("/events/lan/my-seat", { seatId: seat.id }).expect(200);
    await as(mod, "max").put("/events/lan/checkins/u-anna", { checkedIn: true }).expect(200);
    await handlers.get("user.deleted")?.({ userId: "u-anna" });
    expect(mod.db.prepare("SELECT user_id FROM seats_seats WHERE id = ?").get(seat.id)).toEqual({ user_id: null });
    expect(mod.db.prepare("SELECT COUNT(*) AS n FROM seats_checkins").get()).toEqual({ n: 0 });
  });
});
