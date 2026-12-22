// The connector types setup can add, and the problems it answers with (a mistake to fix, already in the project, page rules differ, name taken).

import { AD_TYPES } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import { type Database, schema } from "@pragnatics/db";
import type { PageRuleKey } from "../page-rules.ts";

export const { connectors, projectConnectors, projects } = schema;
export type Db = Database;
export type Connector = typeof connectors.$inferSelect;

/** Connector types that can be added this way. */
export const SETUP_TYPES = [
  "umami",
  "ga4",
  "gsc",
  "bing",
  "github",
  "pragnatics",
  ...AD_TYPES,
] as const;
export type SetupType = (typeof SETUP_TYPES)[number];

/** A mistake in what was given, or a key the service refused: the message says what to fix. */
export class SetupProblem extends PragnaticsError {
  constructor(message: string) {
    super(message);
    this.name = "SetupProblem";
  }
}

/** The connector is already in this project. */
export class AlreadyInProject extends PragnaticsError {
  readonly code = "already_in_project";
  constructor(message: string) {
    super(message);
    this.name = "AlreadyInProject";
  }
}

/**
 * A connector already in Pragnatics, linked into a project whose website
 * connectors keep other page rules: one set must apply to both, and the
 * caller hasn't said which (AddOptions.pageRules).
 */
export class PageRulesDiffer extends PragnaticsError {
  readonly code = "page_rules_differ";
  constructor(
    /** What differs: each rule as the project keeps it and as the connector does. */
    readonly differences: { rule: PageRuleKey; project: string; connector: string }[],
  ) {
    const value = (text: string) => text.replace(/^[^:]*: /, "");
    const list = differences
      .map(
        (d) => `${d.rule}: this project ${value(d.project)}, the connector ${value(d.connector)}`,
      )
      .join("; ");
    super(
      `This connector is already in Pragnatics with other page rules than this project's (${list}). One set must apply to both, so their pages match. Choose to keep this project's rules or to use the connector's (in the app; --page-rules project or connector on the command line). Pages already stored are counted again with the rules chosen.`,
    );
    this.name = "PageRulesDiffer";
  }
}

/** Another connector in a project that would use this one already has the name. */
export class NameTaken extends PragnaticsError {
  readonly code = "name_taken";
  constructor(message: string) {
    super(message);
    this.name = "NameTaken";
  }
}
