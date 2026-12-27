/*
 * Reine Turnierlogik ohne Datenbank: Setzliste, K.-o.-Baum, Gruppen, Tabellen.
 * Alles hier ist deterministisch (Zufall nur über den übergebenen `random`), damit Tests stabil sind.
 */

export type Format = "ko" | "groups" | "groups_ko";

/** Ein Match, wie es angelegt wird (Einträge per Index in der Setzliste bzw. per ID). */
export type PlannedMatch = {
  stage: "group" | "ko";
  groupNo: number | null;
  roundNo: number;
  position: number;
  entryA: string | null;
  entryB: string | null;
};

export type ScoredMatch = {
  groupNo: number | null;
  entryA: string | null;
  entryB: string | null;
  scoreA: number | null;
  scoreB: number | null;
  done: boolean;
};

export type StandingRow = {
  entryId: string;
  played: number;
  wins: number;
  draws: number;
  losses: number;
  scored: number;
  conceded: number;
  points: number;
};

/** Fisher-Yates mit austauschbarer Zufallsquelle. */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

export function nextPowerOfTwo(count: number) {
  let size = 1;
  while (size < count) size *= 2;
  return size;
}

/**
 * Klassische Setzreihenfolge für einen Baum der Größe `size` (Zweierpotenz): Setzplatz 1 und 2
 * treffen erst im Finale aufeinander, 1 spielt in Runde 1 gegen den schwächsten. Für 8:
 * [1, 8, 4, 5, 2, 7, 3, 6].
 */
export function seedOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const next = order.length * 2 + 1;
    order = order.flatMap((seed) => [seed, next - seed]);
  }
  return order;
}

/** Anzahl der K.-o.-Runden für `entries` Teilnehmer. */
export function koRoundCount(entries: number) {
  return Math.max(1, Math.log2(nextPowerOfTwo(Math.max(2, entries))));
}

/**
 * K.-o.-Baum aus einer Setzliste (Index 0 = Setzplatz 1). Freilose (null) bekommen die besten
 * Setzplätze; bei mehr als der Hälfte Teilnehmern spielt nie ein Freilos gegen ein Freilos.
 */
export function planKnockout(seeded: readonly string[]): PlannedMatch[] {
  if (seeded.length < 2) throw new Error("Mindestens zwei Teilnehmer");
  const size = nextPowerOfTwo(seeded.length);
  const order = seedOrder(size);
  const rounds = Math.log2(size);
  const matches: PlannedMatch[] = [];
  for (let position = 0; position < size / 2; position += 1) {
    const a = order[position * 2]!;
    const b = order[position * 2 + 1]!;
    matches.push({
      stage: "ko",
      groupNo: null,
      roundNo: 1,
      position,
      entryA: seeded[a - 1] ?? null,
      entryB: seeded[b - 1] ?? null
    });
  }
  for (let round = 2; round <= rounds; round += 1) {
    for (let position = 0; position < size / 2 ** round; position += 1) {
      matches.push({ stage: "ko", groupNo: null, roundNo: round, position, entryA: null, entryB: null });
    }
  }
  return matches;
}

/** Wohin der Sieger eines K.-o.-Matches weiterzieht; null im Finale. */
export function nextKoSlot(roundNo: number, position: number, rounds: number) {
  if (roundNo >= rounds) return null;
  return { roundNo: roundNo + 1, position: Math.floor(position / 2), slot: position % 2 === 0 ? ("a" as const) : ("b" as const) };
}

/** Verteilt die Setzliste in Schlangenlinie auf `groupCount` Gruppen (1, 2, 2, 1, 1, 2 …). */
export function distributeIntoGroups(seeded: readonly string[], groupCount: number): string[][] {
  const groups: string[][] = Array.from({ length: groupCount }, () => []);
  seeded.forEach((entry, index) => {
    const lap = Math.floor(index / groupCount);
    const offset = index % groupCount;
    const group = lap % 2 === 0 ? offset : groupCount - 1 - offset;
    groups[group]!.push(entry);
  });
  return groups;
}

/** Jeder gegen jeden (Rundenturnier, Kreisverfahren); jede Runde ein Spieltag. */
export function planRoundRobin(entries: readonly string[], groupNo: number): PlannedMatch[] {
  const list: Array<string | null> = [...entries];
  if (list.length % 2 === 1) list.push(null);
  const count = list.length;
  const matches: PlannedMatch[] = [];
  let position = 0;
  for (let round = 0; round < count - 1; round += 1) {
    for (let index = 0; index < count / 2; index += 1) {
      const a = list[index] ?? null;
      const b = list[count - 1 - index] ?? null;
      if (a && b) {
        // Heim/Gast abwechseln, damit niemand immer links steht.
        const swap = round % 2 === 1 && index === 0;
        matches.push({ stage: "group", groupNo, roundNo: round + 1, position, entryA: swap ? b : a, entryB: swap ? a : b });
        position += 1;
      }
    }
    // Ersten festhalten, Rest im Kreis drehen.
    const last = list.pop()!;
    list.splice(1, 0, last);
  }
  return matches;
}

/** Punkte: Sieg 3, Unentschieden 1. Reihenfolge: Punkte, Tordifferenz, erzielte, Siege, Eingabereihenfolge. */
export function standings(entryIds: readonly string[], matches: readonly ScoredMatch[]): StandingRow[] {
  const rows = new Map<string, StandingRow>(
    entryIds.map((entryId) => [entryId, { entryId, played: 0, wins: 0, draws: 0, losses: 0, scored: 0, conceded: 0, points: 0 }])
  );
  for (const match of matches) {
    if (!match.done || match.scoreA === null || match.scoreB === null || !match.entryA || !match.entryB) continue;
    const a = rows.get(match.entryA);
    const b = rows.get(match.entryB);
    if (!a || !b) continue;
    a.played += 1;
    b.played += 1;
    a.scored += match.scoreA;
    a.conceded += match.scoreB;
    b.scored += match.scoreB;
    b.conceded += match.scoreA;
    if (match.scoreA > match.scoreB) {
      a.wins += 1;
      b.losses += 1;
      a.points += 3;
    } else if (match.scoreA < match.scoreB) {
      b.wins += 1;
      a.losses += 1;
      b.points += 3;
    } else {
      a.draws += 1;
      b.draws += 1;
      a.points += 1;
      b.points += 1;
    }
  }
  const order = new Map(entryIds.map((entryId, index) => [entryId, index]));
  return [...rows.values()].sort(
    (x, y) =>
      y.points - x.points ||
      y.scored - y.conceded - (x.scored - x.conceded) ||
      y.scored - x.scored ||
      y.wins - x.wins ||
      (order.get(x.entryId) ?? 0) - (order.get(y.entryId) ?? 0)
  );
}

/**
 * Setzliste für die K.-o.-Phase nach den Gruppen: erst alle Gruppensieger, dann alle Zweiten usw.
 * Mit der klassischen Setzreihenfolge treffen Erste auf Zweite anderer Gruppen (A1–B2, B1–A2).
 */
export function seedFromGroups(tables: ReadonlyArray<readonly StandingRow[]>, advancePerGroup: number): string[] {
  const seeded: string[] = [];
  for (let place = 0; place < advancePerGroup; place += 1) {
    const atPlace = tables.map((table) => table[place]?.entryId).filter((entry): entry is string => Boolean(entry));
    seeded.push(...atPlace);
  }
  return seeded;
}

/**
 * Erste K.-o.-Runde nach Gruppen: Paarungen aus derselben Gruppe auflösen, indem die zweite Seite mit der
 * zweiten Seite eines anderen Matches getauscht wird (bei 3, 5, 6 … Gruppen liefert die Setzreihenfolge allein
 * sonst z. B. C1 gegen C2). Freilose (null) bleiben, wo sie sind.
 */
export function separateGroups(matches: PlannedMatch[], groupOf: ReadonlyMap<string, number | null>): PlannedMatch[] {
  const result = matches.map((match) => ({ ...match }));
  const first = result.filter((match) => match.roundNo === 1);
  const clash = (a: string | null, b: string | null) => Boolean(a && b && groupOf.get(a) !== undefined && groupOf.get(a) === groupOf.get(b));
  for (const match of first) {
    if (!clash(match.entryA, match.entryB)) continue;
    const partner = first.find(
      (other) =>
        other !== match &&
        other.entryB !== null &&
        !clash(match.entryA, other.entryB) &&
        !clash(other.entryA, match.entryB)
    );
    if (partner) [match.entryB, partner.entryB] = [partner.entryB, match.entryB];
  }
  return result;
}

/** Teams aus Angemeldeten: zufällig gemischt, keins größer als `teamSize`, Größen unterscheiden sich höchstens um 1. */
export function drawTeams<T>(players: readonly T[], teamSize: number, random: () => number = Math.random): T[][] {
  const count = Math.max(2, Math.ceil(players.length / teamSize));
  const teams: T[][] = Array.from({ length: count }, () => []);
  shuffle(players, random).forEach((player, index) => teams[index % count]!.push(player));
  return teams;
}
