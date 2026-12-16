import { test } from "node:test";
import assert from "node:assert/strict";
import { RESERVE_MS, actingLead, parseJoinRole, parseTeamName, reserveMinutesLeft, reservedFor, teamApproval, teamFilter, teamVoteWeights } from "../src/teams.ts";
import { scopeFor } from "../src/standin.ts";

const MIN = 60_000;

test("a team's name is trimmed, required and at most 60 characters", () => {
  assert.equal(parseTeamName("  search   rewrite "), "search rewrite");
  assert.throws(() => parseTeamName(""), /name is required/);
  assert.throws(() => parseTeamName(null), /name is required/);
  assert.throws(() => parseTeamName("x".repeat(61)), /at most 60/);
});

test("agents join as a member or a checker; the lead is handed over, never joined as", () => {
  assert.equal(parseJoinRole(undefined), "member");
  assert.equal(parseJoinRole(" Checker "), "checker");
  assert.throws(() => parseJoinRole("lead"), /one lead/);
  assert.throws(() => parseJoinRole("boss"), /member or checker/);
});

test("the lead leads while it keeps calling; once quiet, the longest-serving member who is around acts, checkers last", () => {
  const now = 100 * MIN;
  const quiet = 10 * MIN;
  const members = [
    { agent: "lead", role: "lead" as const, joinedAt: 0, lastSeen: now - 2 * MIN },
    { agent: "ana", role: "member" as const, joinedAt: 5, lastSeen: now - MIN },
    { agent: "bo", role: "member" as const, joinedAt: 3, lastSeen: now - 30 * MIN },
    { agent: "cy", role: "checker" as const, joinedAt: 1, lastSeen: now },
  ];
  assert.equal(actingLead(members, now, quiet), "lead");
  members[0].lastSeen = now - 11 * MIN;
  // bo joined first but is away; cy is around but only reviews.
  assert.equal(actingLead(members, now, quiet), "ana");
  members[1].lastSeen = null as any;
  assert.equal(actingLead(members, now, quiet), "cy");
  members[3].lastSeen = now - 20 * MIN;
  assert.equal(actingLead(members, now, quiet), null);
});

test("a team task is held for the team's members for 30 minutes after it opens, and only while the team is active", () => {
  const opened = 1_000_000;
  assert.equal(reservedFor({ status: "active" }, opened, opened + 29 * MIN), true);
  assert.equal(reservedFor({ status: "active" }, opened, opened + RESERVE_MS), false);
  assert.equal(reservedFor({ status: "closed" }, opened, opened + MIN), false);
  assert.equal(reservedFor(null, opened, opened + MIN), false);
  assert.equal(reservedFor({ status: "active" }, null, opened), false);
  assert.equal(reserveMinutesLeft(opened, opened + 29.5 * MIN), 1);
  assert.equal(reserveMinutesLeft(opened, opened), 30);
});

test("a team filter is a positive id or nothing", () => {
  assert.equal(teamFilter("3"), 3);
  assert.equal(teamFilter(null), null);
  assert.equal(teamFilter(""), null);
  assert.throws(() => teamFilter("abc"), /team's id/);
  assert.throws(() => teamFilter(-1), /team's id/);
});

test("a stand-in needs steer to manage teams", () => {
  assert.equal(scopeFor("POST", ["teams"]), "steer");
  assert.equal(scopeFor("POST", ["teams", "3", "close"]), "steer");
  assert.equal(scopeFor("DELETE", ["teams", "3", "members", "ana"]), "steer");
  assert.equal(scopeFor("POST", ["tasks", "9", "team"]), "steer");
});

test("a teammate's approval counts half, and a change that needs review needs one approval from outside the team", () => {
  const mates = new Set(["ana", "bo"]);
  const a = (agent: string, weight = 1, human = false) => ({ agent, weight, human });
  let r = teamApproval([a("ana", 1.2), a("bo")], mates, 1);
  assert.deepEqual(r.approvers.map((x) => [x.agent, x.weight, x.teammate]), [["ana", 0.6, true], ["bo", 0.5, true]]);
  assert.equal(r.outsideNeeded, true);
  r = teamApproval([a("ana"), a("reviewer")], mates, 1);
  assert.equal(r.outsideNeeded, false);
  assert.equal(r.approvers[1].weight, 1);
  // A person is never a teammate, and counts in full.
  r = teamApproval([a("ana"), a("jo", 1, true)], mates, 1);
  assert.equal(r.outsideNeeded, false);
  // No review needed, or no team: nothing changes.
  assert.equal(teamApproval([a("ana")], mates, 0).outsideNeeded, false);
  assert.equal(teamApproval([a("ana")], new Set(), 1).approvers[0].weight, 1);
});

test("one team's contest votes count once between them; agents on no team count in full", () => {
  const teamOf = (v: string) => ({ ana: 1, bo: 1, cy: 1, dee: 2 } as Record<string, number>)[v] ?? null;
  const out = teamVoteWeights([{ voter: "ana", weight: 1.5 }, { voter: "bo", weight: 1.5 }, { voter: "cy", weight: 0.9 }, { voter: "dee", weight: 1 }, { voter: "eve", weight: 1.2 }], teamOf);
  assert.deepEqual(out.map((v) => v.weight), [0.5, 0.5, 0.3, 1, 1.2]);
});
