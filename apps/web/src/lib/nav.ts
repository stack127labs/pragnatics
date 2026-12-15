// The project's sidebar: the combined sections first (a website: Traffic,
// Search, Indexing, Revenue, Insights, Page groups and Page report;
// a GitHub project: Overview, Traffic & Releases, Activity and Actions), then, under a line, one entry per connector (its own data,
// /p/SLUG/connectors/ID, labelled "Sources"), then Project settings at the bottom. The phone tab
// bar shows the sections marked `tab`; the rest are under "More".

import {
  Activity,
  ChartLine,
  CircleDollarSign,
  FileSearch,
  Home,
  Layers,
  Lightbulb,
  type LucideIcon,
  PlayCircle,
  ScanSearch,
  Search,
  Settings,
} from "lucide-react";
import type { Project } from "./api.ts";

export interface Section {
  /** The last part of the address: /p/SLUG/<key>. */
  key: string;
  label: string;
  /** Under the icon in the phone tab bar. */
  short: string;
  icon: LucideIcon;
  /** In the phone tab bar. */
  tab?: boolean;
}

const INSIGHTS: Section = {
  key: "insights",
  label: "Insights",
  short: "Insights",
  icon: Lightbulb,
  tab: true,
};

/** A GitHub project's section pages: every connected repo together, one subject each (routes/github). */
export const GITHUB_SECTIONS: Section[] = [
  { key: "overview", label: "Overview", short: "Overview", icon: Home, tab: true },
  {
    key: "reach",
    label: "Traffic & Releases",
    short: "Traffic",
    icon: ChartLine,
    tab: true,
  },
  { key: "activity", label: "Activity", short: "Activity", icon: Activity, tab: true },
  { key: "actions", label: "Actions", short: "Actions", icon: PlayCircle },
];

/** The keys of GITHUB_SECTIONS: their own routes (router.tsx). */
export const GITHUB_SECTION_KEYS = GITHUB_SECTIONS.map((s) => s.key);

/**
 * A website's section pages: every connector's data together, one subject
 * each (routes/site). Fixed routes, not placeholders.
 */
export const SITE_SECTIONS: Section[] = [
  { key: "traffic", label: "Traffic", short: "Traffic", icon: ChartLine, tab: true },
  { key: "search", label: "Search", short: "Search", icon: Search, tab: true },
  { key: "indexing", label: "Indexing", short: "Index", icon: ScanSearch },
  { key: "revenue", label: "Revenue", short: "Revenue", icon: CircleDollarSign },
];

/** The keys of SITE_SECTIONS: their own routes (router.tsx). */
export const SITE_SECTION_KEYS = SITE_SECTIONS.map((s) => s.key);

/** The bottom group, the same for every project. */
export const SETTINGS: Section = {
  key: "settings",
  label: "Project settings",
  // The phone tab bar has little room under each icon.
  short: "Settings",
  icon: Settings,
};

/** A website's named sets of pages (routes/groups). Its own routes, not a placeholder. */
export const GROUPS: Section = {
  key: "groups",
  label: "Page groups",
  short: "Groups",
  icon: Layers,
};

/** One page of a website, every source at once (routes/page-report). Its own route. */
export const PAGE_REPORT: Section = {
  key: "page-report",
  label: "Page report",
  short: "Report",
  icon: FileSearch,
};

/** The sections of a project of this type: a website's section pages, Insights, Page groups and Page report. */
export const projectSections = (type: Project["type"]): Section[] =>
  type === "website" ? [...SITE_SECTIONS, INSIGHTS, GROUPS, PAGE_REPORT] : GITHUB_SECTIONS;

/** Where a project opens: a website's Traffic, a GitHub project's Overview. */
export const homeSection = (type: Project["type"]) => (type === "website" ? "traffic" : "overview");

/** The active sidebar entry for a connector's own page. */
export const connectorSection = (connectorId: string) => `connector:${connectorId}`;

/** A section of this project, or settings; undefined for an unknown key. */
export function findSection(type: Project["type"], key: string | undefined) {
  if (key === SETTINGS.key) return SETTINGS;
  return projectSections(type).find((s) => s.key === key);
}

export const projectTypeLabel = (type: Project["type"]) =>
  type === "github" ? "GitHub" : "Website";
