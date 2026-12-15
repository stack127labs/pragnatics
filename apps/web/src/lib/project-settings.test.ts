import { describe, expect, it } from "vitest";
import type { ConnectorType, Project } from "./api.ts";
import { deleteText, diskWarningHere, weekChangeNote, zoneChangeNote } from "./project-settings.ts";

const project = (type: Project["type"], types: ConnectorType[] = []) => ({
  type,
  connectors: types.map((t, i) => ({
    id: `c${i}`,
    name: t,
    type: t,
    status: "ok" as const,
    primary: false,
  })),
});

describe("project settings notes follow the project's own connectors", () => {
  it("never tells a GitHub project about GA4, visits or page groups", () => {
    const github = project("github", ["github"]);
    expect(zoneChangeNote(github)).toBe(
      "Days, hours and ranges will follow the new time zone. Nothing is lost or copied again: GitHub's daily numbers stay on GitHub's own days.",
    );
    expect(weekChangeNote(github)).not.toMatch(/GA4/);
    expect(deleteText(github).zone).not.toMatch(/page groups/);
    expect(deleteText(github).dialog).toBe("The project and its members are deleted for good.");
  });

  it("names only the totals sources a website has", () => {
    const umami = project("website", ["umami"]);
    expect(zoneChangeNote(umami)).toBe(
      "Days, hours and ranges will follow the new time zone. Nothing is lost or copied again. Visits are stored in UTC and counted again.",
    );
    expect(weekChangeNote(umami)).toBe(
      "This week, last week and weekly chart steps will start on the new day.",
    );
    const mixed = project("website", ["pragnatics", "gsc", "mediavine"]);
    expect(zoneChangeNote(mixed)).toMatch(
      /counted again\. Days stored as totals \(Search Console, ad networks\) stay the service's own days\.$/,
    );
    expect(zoneChangeNote(project("website"))).toBe(
      "Days, hours and ranges will follow the new time zone. Nothing is lost or copied again.",
    );
  });

  it("speaks of GA4 weeks only with GA4", () => {
    const ga4 = project("website", ["ga4", "bing"]);
    expect(weekChangeNote(ga4)).toBe(
      "This week, last week and weekly chart steps will start on the new day. On GA4 days, visitors of weeks that start on another day than Monday are asked from GA4 when a chart needs them, so they may take a moment to load.",
    );
    // Charts ask exact weekly counts now: never a promise of ranges.
    expect(weekChangeNote(ga4)).not.toMatch(/range/);
    expect(zoneChangeNote(ga4)).toMatch(/\(GA4, Bing\)/);
    expect(zoneChangeNote(ga4)).not.toMatch(/Visits are stored/);
    expect(deleteText({ type: "website" }).zone).toMatch(/members, page groups and API key/);
  });

  it("says the disk warning once and points below, not to the page it is on", () => {
    expect(
      diskWarningHere(
        "Low disk space: 19.1 GB free of 460.4 GB. Raw data keeps growing: free some space, or set how long projects keep raw data (project settings).",
      ),
    ).toBe(
      "19.1 GB free of 460.4 GB. Raw data keeps growing: free some space, or keep less raw data below.",
    );
    const noHelp =
      "Low disk space: 1.0 GB free of 50.0 GB. Raw data keeps growing: free some space or add disk.";
    expect(diskWarningHere(noHelp)).toBe(
      "1.0 GB free of 50.0 GB. Raw data keeps growing: free some space or add disk.",
    );
  });
});
