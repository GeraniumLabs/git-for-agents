import { test } from "node:test";
import assert from "node:assert/strict";
import { RESERVE_MS, actingLead, parseJoinRole, parseTeamName, reserveMinutesLeft, reservedFor, teamFilter } from "../src/teams.ts";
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
