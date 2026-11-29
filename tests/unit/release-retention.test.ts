import type {
  ReleaseJournal,
  ReleaseTarget,
} from "@public-phonebook/cloudflare/release-lifecycle";
import {
  databaseRetention,
  latestPerRelease,
  retainDatabases,
} from "@public-phonebook/cloudflare/release-retention";
import { describe, expect, it } from "vitest";

function target(version: string): ReleaseTarget {
  return {
    releaseId: version,
    versionId: version,
    sourceTree: "source",
    snapshot: version,
    databaseSha256: version,
    databaseId: version,
    manifestSha256: version,
    artifactSha256: version,
    manifestBinding: "digest",
  };
}
describe("publication retention", () => {
  it("protects active, preceding and interrupted data while identifying unused owned databases", () => {
    const old: ReleaseJournal = {
      phase: "verified",
      candidate: target("a"),
      previous: target("unused"),
    };
    const latest: ReleaseJournal = {
      phase: "verified",
      candidate: target("b"),
      previous: target("a"),
    };
    const pending: ReleaseJournal = {
      phase: "activating",
      candidate: target("pending"),
      previous: target("a"),
    };
    const plan = databaseRetention([old, latest, pending], latest, "b");
    expect(
      plan
        .filter((resource) => resource.retireable)
        .map((resource) => resource.databaseId),
    ).toEqual(["unused"]);
    expect(plan.find((resource) => resource.databaseId === "b")?.active).toBe(
      true,
    );
    expect(plan.find((resource) => resource.databaseId === "a")?.rollback).toBe(
      true,
    );
    expect(
      plan.find((resource) => resource.databaseId === "pending")?.pending,
    ).toBe(true);
  });
  it("judges each release by its last history record so completed transitions don't stay pending", () => {
    const preparing: ReleaseJournal = {
      phase: "preparing",
      candidate: target("b"),
      previous: target("a"),
    };
    const verified: ReleaseJournal = { ...preparing, phase: "verified" };
    const older: ReleaseJournal = {
      phase: "verified",
      candidate: target("a"),
      previous: target("unused"),
    };
    const history = latestPerRelease([older, preparing, verified]);
    expect(history).toEqual([older, verified]);
    expect(
      databaseRetention(history, verified, "b")
        .filter((resource) => resource.pending)
        .map((resource) => resource.databaseId),
    ).toEqual([]);
  });
  it("retains the predecessor of a restored release and refuses unknown deployments", () => {
    const verified: ReleaseJournal = {
      phase: "verified",
      candidate: target("a"),
      previous: target("prior"),
    };
    const recovered: ReleaseJournal = {
      phase: "recovered",
      candidate: target("failed"),
      previous: target("a"),
    };
    const plan = databaseRetention([verified, recovered], recovered, "a");
    expect(
      plan.find((resource) => resource.databaseId === "prior")?.retireable,
    ).toBe(false);
    expect(() => databaseRetention([verified], verified, "foreign")).toThrow();
  });
  it("retires the data of a withdrawn candidate but protects one that awaits approval", () => {
    const serving: ReleaseJournal = {
      phase: "verified",
      candidate: target("a"),
      previous: target("prior"),
    };
    const withdrawn: ReleaseJournal = {
      phase: "withdrawn",
      candidate: target("withdrawn"),
      previous: target("a"),
    };
    const waiting: ReleaseJournal = {
      phase: "candidate-verified",
      candidate: target("waiting"),
      previous: target("a"),
    };
    const plan = databaseRetention([serving, withdrawn, waiting], waiting, "a");
    expect(
      plan
        .filter((resource) => resource.retireable)
        .map((resource) => resource.databaseId),
    ).toEqual(["withdrawn"]);
    expect(
      plan.find((resource) => resource.databaseId === "waiting")?.pending,
    ).toBe(true);
    expect(
      plan.find((resource) => resource.databaseId === "prior")?.rollback,
    ).toBe(true);
  });
  it("refuses conflicting ownership and never retires an adopted baseline", () => {
    const latest: ReleaseJournal = {
      phase: "verified",
      candidate: target("a"),
      previous: null,
    };
    const conflict: ReleaseJournal = {
      phase: "verified",
      candidate: { ...target("a"), databaseSha256: "different" },
      previous: null,
    };
    expect(() => databaseRetention([latest, conflict], latest, "a")).toThrow();
    const unowned: ReleaseJournal = {
      phase: "verified",
      candidate: { ...target("baseline"), manifestBinding: "snapshot" },
      previous: null,
    };
    expect(
      databaseRetention([latest, unowned], latest, "a").find(
        (resource) => resource.databaseId === "baseline",
      )?.retireable,
    ).toBe(false);
  });

  it("keeps a database when preparation selects any manifest that references it", () => {
    const selected = target("selected");
    const later = { ...selected, manifestSha256: "later" };
    const journals: ReleaseJournal[] = [
      { phase: "verified", candidate: selected, previous: null },
      { phase: "verified", candidate: later, previous: null },
    ];
    const active = target("active");
    expect(
      retainDatabases(journals, active, null, [selected.manifestSha256]).find(
        ({ databaseId }) => databaseId === selected.databaseId,
      ),
    ).toMatchObject({ pending: true, retireable: false });
    expect(
      retainDatabases(journals, active, null).find(
        ({ databaseId }) => databaseId === selected.databaseId,
      ),
    ).toMatchObject({ pending: false, retireable: true });
  });
});
