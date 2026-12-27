import { describe, expect, it } from "vitest";
import {
  distributeIntoGroups,
  drawTeams,
  nextKoSlot,
  planKnockout,
  planRoundRobin,
  seedFromGroups,
  separateGroups,
  seedOrder,
  standings
} from "../src/bracket";

describe("Turnierlogik", () => {
  it("setzt klassisch: 1 und 2 treffen erst im Finale", () => {
    expect(seedOrder(2)).toEqual([1, 2]);
    expect(seedOrder(4)).toEqual([1, 4, 2, 3]);
    expect(seedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
  });

  it("baut einen K.-o.-Baum mit Freilosen für die besten Setzplätze", () => {
    const matches = planKnockout(["s1", "s2", "s3", "s4", "s5"]);
    const first = matches.filter((match) => match.roundNo === 1);
    expect(first.map((match) => [match.entryA, match.entryB])).toEqual([
      ["s1", null],
      ["s4", "s5"],
      ["s2", null],
      ["s3", null]
    ]);
    expect(matches.filter((match) => match.roundNo === 2)).toHaveLength(2);
    expect(matches.filter((match) => match.roundNo === 3)).toHaveLength(1);
    // Nie Freilos gegen Freilos
    for (let size = 2; size <= 33; size += 1) {
      const plan = planKnockout(Array.from({ length: size }, (_, index) => `e${index}`));
      expect(plan.filter((match) => match.roundNo === 1).every((match) => match.entryA || match.entryB)).toBe(true);
    }
    expect(() => planKnockout(["allein"])).toThrow();
  });

  it("findet das Folgematch", () => {
    expect(nextKoSlot(1, 0, 3)).toEqual({ roundNo: 2, position: 0, slot: "a" });
    expect(nextKoSlot(1, 3, 3)).toEqual({ roundNo: 2, position: 1, slot: "b" });
    expect(nextKoSlot(3, 0, 3)).toBeNull();
  });

  it("plant Jeder gegen jeden ohne doppelte Paarungen", () => {
    for (const size of [2, 3, 4, 5, 8]) {
      const entries = Array.from({ length: size }, (_, index) => `e${index}`);
      const matches = planRoundRobin(entries, 1);
      expect(matches).toHaveLength((size * (size - 1)) / 2);
      const pairs = new Set(matches.map((match) => [match.entryA, match.entryB].sort().join("-")));
      expect(pairs.size).toBe(matches.length);
      // Niemand spielt zweimal am selben Spieltag
      for (const round of new Set(matches.map((match) => match.roundNo))) {
        const inRound = matches.filter((match) => match.roundNo === round).flatMap((match) => [match.entryA, match.entryB]);
        expect(new Set(inRound).size).toBe(inRound.length);
      }
    }
  });

  it("verteilt in Schlangenlinie auf Gruppen", () => {
    expect(distributeIntoGroups(["1", "2", "3", "4", "5", "6"], 2)).toEqual([
      ["1", "4", "5"],
      ["2", "3", "6"]
    ]);
  });

  it("rechnet Tabellen mit Punkten, Differenz und erzielten Punkten", () => {
    const table = standings(
      ["a", "b", "c"],
      [
        { groupNo: 1, entryA: "a", entryB: "b", scoreA: 2, scoreB: 2, done: true },
        { groupNo: 1, entryA: "a", entryB: "c", scoreA: 3, scoreB: 0, done: true },
        { groupNo: 1, entryA: "b", entryB: "c", scoreA: 1, scoreB: 0, done: true },
        { groupNo: 1, entryA: "b", entryB: "c", scoreA: 9, scoreB: 0, done: false }
      ]
    );
    expect(table.map((row) => [row.entryId, row.points, row.scored - row.conceded])).toEqual([
      ["a", 4, 3],
      ["b", 4, 1],
      ["c", 0, -4]
    ]);
  });

  it("kreuzt Gruppenerste und -zweite in der K.-o.-Phase", () => {
    const row = (entryId: string) => ({ entryId, played: 0, wins: 0, draws: 0, losses: 0, scored: 0, conceded: 0, points: 0 });
    const seeded = seedFromGroups(
      [
        [row("A1"), row("A2"), row("A3")],
        [row("B1"), row("B2"), row("B3")]
      ],
      2
    );
    expect(seeded).toEqual(["A1", "B1", "A2", "B2"]);
    const ko = planKnockout(seeded).filter((match) => match.roundNo === 1);
    expect(ko.map((match) => [match.entryA, match.entryB])).toEqual([
      ["A1", "B2"],
      ["B1", "A2"]
    ]);
  });

  it("trennt Gruppen in der ersten K.-o.-Runde auch bei drei Gruppen", () => {
    const row = (entryId: string) => ({ entryId, played: 0, wins: 0, draws: 0, losses: 0, scored: 0, conceded: 0, points: 0 });
    for (const advance of [2, 3]) {
      const tables = ["A", "B", "C"].map((group) => Array.from({ length: advance }, (_, place) => row(`${group}${place + 1}`)));
      const groupOf = new Map(tables.flat().map((entry) => [entry.entryId, entry.entryId.charCodeAt(0)]));
      const plan = separateGroups(planKnockout(seedFromGroups(tables, advance)), groupOf);
      for (const match of plan.filter((entry) => entry.roundNo === 1 && entry.entryA && entry.entryB)) {
        expect(groupOf.get(match.entryA!)).not.toBe(groupOf.get(match.entryB!));
      }
      expect(plan.filter((entry) => entry.roundNo === 1).flatMap((entry) => [entry.entryA, entry.entryB]).filter(Boolean).sort()).toEqual(
        tables.flat().map((entry) => entry.entryId).sort()
      );
    }
  });

  it("lost Teams mit fast gleicher Größe aus", () => {
    let seed = 1;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const teams = drawTeams(["a", "b", "c", "d", "e", "f", "g"], 2, random);
    expect(teams).toHaveLength(4);
    expect(teams.map((team) => team.length).sort()).toEqual([1, 2, 2, 2]);
    expect(teams.flat().sort()).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });
});
