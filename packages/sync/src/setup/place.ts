// Places a connector in a project: a new one, or one already in Pragnatics linked with the page rules both keep.
import { AD_TYPES, serviceTitle } from "@pragnatics/connectors";
import { DEFAULT_PAGE_KEY_SETTINGS, encryptSecret, PragnaticsError } from "@pragnatics/core";
import {
  and,
  assertConnectorFits,
  eq,
  findConnector,
  linkConnector,
  lockPageRules,
  type PageRules,
  pageRulesOf,
  projectPageRules,
  saveCredential,
  sourceKey,
  updateConnectorStatus,
} from "@pragnatics/db";
import { inArray, ne, sql } from "drizzle-orm";
import {
  addHosts,
  checkPageRules,
  describePageRule,
  hostnameOf,
  linkedRuleConnectors,
  pageRuleDifferences,
  sameRules,
} from "../page-rules.ts";
import type { AddOptions } from "./input.ts";
import { assertNameFree, defaultName, lockConnectorNames, nameTakenIn, numbered } from "./names.ts";
import {
  AlreadyInProject,
  type Connector,
  connectors,
  type Db,
  NameTaken,
  PageRulesDiffer,
  projectConnectors,
  projects,
  SetupProblem,
  type SetupType,
} from "./problems.ts";

// ---------------------------------------------------------------------------
// Add: a new connector, or one already in Pragnatics linked to the project
// ---------------------------------------------------------------------------

export interface AddResult {
  connector: { id: string; name: string; type: string };
  /** It was already in Pragnatics: its data is there at once. */
  linked: boolean;
  /** It became the project's primary analytics connector. */
  primary: boolean;
  /** A new connector's page rules came from the project's primary analytics connector. */
  pageRulesFromPrimary: boolean;
  /** What it reads, for messages (sc-domain:x.com, owner/repo, …). */
  label: string;
  /** One plain sentence about what was done. */
  message: string;
  /** Plain lines with more detail (GitHub access, GA4 property settings). */
  notes: string[];
  /**
   * Hostnames the new connector's service filled in on the project's other
   * connectors (they had none), each asked for a re-count, and the projects
   * whose page rules that changed: for the audit log.
   */
  hostnamesFilled?: { hostnames: string[]; connectorIds: string[]; projectIds: string[] };
  /**
   * A linked connector's page rules differed from the project's: the set
   * kept (AddOptions.pageRules), what changed, the connectors changed (each
   * asked for a re-count) and the projects whose page rules that changed:
   * for the audit log.
   */
  pageRulesAligned?: {
    kept: "project" | "connector";
    changed: Record<string, { from: unknown; to: unknown }>;
    connectorIds: string[];
    projectIds: string[];
  };
}

const FIRST_SYNC: Record<string, string> = {
  umami: "The first sync copies its whole history.",
  ga4: "The first sync copies from the property's first day, newest month first.",
  gsc: "The first sync copies the last 16 months, newest first.",
  bing: "The first sync copies what Bing Webmaster Tools keeps.",
  github: "The first sync copies the repo's whole history.",
  pragnatics: "Add its snippet to the site's pages: hits are counted as they arrive.",
  ...Object.fromEntries(
    AD_TYPES.map((type) => [
      type,
      "The first sync copies up to 3 years of revenue, newest first, and then reads the last 3 days again every day, and older days' totals until the network's revenue is final.",
    ]),
  ),
};

export const secretFor = (plain: string, secretKey: string) => encryptSecret(plain, secretKey);

/**
 * The page rules a connector already in Pragnatics and the project must both
 * keep once linked, or null when they keep the same ones already (or the
 * project has no website connector yet: it takes the connector's). Throws
 * PageRulesDiffer when they differ and the caller hasn't chosen. Run with
 * the projects' page rules locked.
 */
async function rulesToKeep(
  tx: Pick<Db, "select">,
  projectId: string,
  existing: Connector,
  options: AddOptions,
): Promise<{ kept: "project" | "connector"; rules: PageRules; other: PageRules } | null> {
  if (!(await hasWebsiteConnector(tx, projectId))) return null;
  const [current] = await tx.select().from(connectors).where(eq(connectors.id, existing.id));
  const project = pageRulesOf(await projectPageRules(tx, projectId));
  const connector = pageRulesOf(current ?? existing);
  const differ = pageRuleDifferences(project, connector);
  if (!differ.length) return null;
  // Only hostnames differ and one side has none: the other side's apply.
  const fill =
    differ.length === 1 && differ[0] === "hostnames"
      ? !project.hostnames.length
        ? "connector"
        : !connector.hostnames.length
          ? "project"
          : undefined
      : undefined;
  const kept = options.pageRules ?? fill;
  if (!kept)
    throw new PageRulesDiffer(
      differ.map((rule) => ({
        rule,
        project: describePageRule(rule, project),
        connector: describePageRule(rule, connector),
      })),
    );
  return kept === "project"
    ? { kept, rules: project, other: connector }
    : { kept, rules: connector, other: project };
}

/**
 * Gives every connector that must keep the project's page rules (now with
 * the linked one) the rules chosen (rulesToKeep), each asked for a re-count.
 * A connector another project uses too changes only when the caller may
 * change it in every project (AddOptions.mayChangeShared).
 */
async function keepRules(
  tx: Pick<Db, "select" | "selectDistinct" | "update" | "execute">,
  projectId: string,
  align: NonNullable<Awaited<ReturnType<typeof rulesToKeep>>>,
  options: AddOptions,
): Promise<NonNullable<AddResult["pageRulesAligned"]>> {
  const linked = await linkedRuleConnectors(tx, projectId);
  const rows = linked.connectorIds.length
    ? await tx
        .select({ id: connectors.id, connector: connectors })
        .from(connectors)
        .where(inArray(connectors.id, linked.connectorIds))
        .orderBy(connectors.id)
        .for("update")
    : [];
  const change = rows.filter((r) => !sameRules(r.connector, align.rules)).map((r) => r.id);
  if (change.length) {
    const [elsewhere] = await tx
      .select({ id: projectConnectors.projectId })
      .from(projectConnectors)
      .where(
        and(
          inArray(projectConnectors.connectorId, change),
          ne(projectConnectors.projectId, projectId),
        ),
      )
      .limit(1);
    if (elsewhere && (await options.mayChangeShared?.(tx, change)) !== true)
      throw new SetupProblem(
        `Keeping ${align.kept === "project" ? "this project's" : "the connector's"} page rules changes connectors that other projects use too, and you can't change page rules in all of them. Ask someone who manages those projects, or choose the other set.`,
      );
    await tx
      .update(connectors)
      .set({
        ...align.rules,
        pageKeysRecount: { requestedAt: new Date().toISOString() },
        updatedAt: new Date(),
      })
      .where(inArray(connectors.id, change));
  }
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of pageRuleDifferences(align.other, align.rules))
    changed[key] = { from: align.other[key], to: align.rules[key] };
  // The projects whose page rules changed: those using a connector that
  // changed (this one's stay when its rules are kept).
  const users = change.length
    ? await tx
        .selectDistinct({ id: projectConnectors.projectId })
        .from(projectConnectors)
        .where(inArray(projectConnectors.connectorId, change))
    : [];
  const projectIds = users
    .map((u) => u.id)
    .filter((id) => align.kept === "connector" || id !== projectId)
    .sort();
  return { kept: align.kept, changed, connectorIds: change, projectIds };
}

/**
 * Places a connector in the project: links the one already in Pragnatics (after
 * `proveAccess`, with this project's key), or makes a new one. Refuses one
 * already in this project and one the project has no room for.
 */
export async function place(
  db: Db,
  projectId: string,
  secretKey: string,
  what: {
    type: SetupType;
    config: Record<string, unknown>;
    label: string;
    plain: string | null;
    trafficAccess?: boolean;
    /** The site's hostnames as the service knows them, for a project's first website connector. */
    hostnames?: () => Promise<string[]>;
    /**
     * The live check for a connector already in Pragnatics, against its stored
     * settings (never the caller's spelling of them): the sync reads it with
     * those, so the key must work with those. Every type has one.
     */
    proveAccess: (existing: Connector) => Promise<void>;
    /** The values of a new connector. No name: "<project> <service>" (`defaultName`). */
    make: () => Promise<
      Pick<typeof connectors.$inferInsert, "visitDefinition" | "saltPeriod"> & {
        /** The new connector's ID, when it had to be known before (Ad Manager's report). */
        id?: string;
        name?: string;
        config?: Record<string, unknown>;
      }
    >;
  },
  options: AddOptions,
): Promise<Omit<AddResult, "notes">> {
  const key = sourceKey(what.type, what.config);
  const existing = await findConnector(db, what.type, key);
  if (existing) {
    const [here] = await db
      .select({ project: projects.name })
      .from(projectConnectors)
      .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
      .where(
        and(
          eq(projectConnectors.projectId, projectId),
          eq(projectConnectors.connectorId, existing.id),
        ),
      );
    if (here)
      throw new AlreadyInProject(
        `"${here.project}" already has ${serviceTitle(what.type)} for ${what.label} ("${existing.name}")`,
      );
  }
  // Before any call to the service: a Search Console or Bing property that
  // overlaps one the project has is refused here (and again when linked).
  await assertConnectorFits(
    db,
    projectId,
    what.type,
    existing?.id,
    typeof what.config.siteUrl === "string" ? what.config.siteUrl : undefined,
  );
  const title = serviceTitle(what.type);
  const linkOptions = { trafficAccess: what.trafficAccess };
  if (existing) {
    await what.proveAccess(existing);
    const { primary, aligned } = await db.transaction(async (tx) => {
      // The page rules of every project concerned (this one's, and the
      // connector's), before any other lock (as changeProjectPageRules).
      const website = existing.type !== "github";
      if (website) {
        const [theirs] = await tx
          .select({ id: projectConnectors.projectId })
          .from(projectConnectors)
          .where(eq(projectConnectors.connectorId, existing.id))
          .limit(1);
        const mine = await linkedRuleConnectors(tx, projectId);
        const other = theirs ? await linkedRuleConnectors(tx, theirs.id) : null;
        const held = [...mine.projectIds, ...(other?.projectIds ?? [])];
        await lockPageRules(tx, held, "exclusive");
        // Who keeps them, read again under the locks: a project linked
        // meanwhile counts (keepRules re-reads this set and may change it).
        const lockedMine = await linkedRuleConnectors(tx, projectId);
        const [theirsNow] = await tx
          .select({ id: projectConnectors.projectId })
          .from(projectConnectors)
          .where(eq(projectConnectors.connectorId, existing.id))
          .limit(1);
        const lockedOther = theirsNow ? await linkedRuleConnectors(tx, theirsNow.id) : null;
        if (
          [...lockedMine.projectIds, ...(lockedOther?.projectIds ?? [])].some(
            (id) => !held.includes(id),
          )
        )
          throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
      }
      const align = website ? await rulesToKeep(tx, projectId, existing, options) : null;
      await lockConnectorNames(tx);
      // Its name stays: refused when another connector here already has it.
      const [current] = await tx
        .select({ name: connectors.name })
        .from(connectors)
        .where(eq(connectors.id, existing.id));
      const name = current?.name ?? existing.name;
      if (await nameTakenIn(tx, [projectId], name, existing.id))
        throw new NameTaken(
          `Another connector in this project is already called ${name}. Rename one of them first.`,
        );
      const linked = await linkConnector(tx, projectId, existing.id, linkOptions);
      if (what.plain)
        await saveCredential(tx, existing.id, projectId, secretFor(what.plain, secretKey));
      await updateConnectorStatus(tx, [existing.id]);
      const aligned = align ? await keepRules(tx, projectId, align, options) : undefined;
      return { ...linked, aligned };
    });
    const ruled = aligned
      ? aligned.kept === "project"
        ? " It now keeps this project's page rules; its stored pages are counted again."
        : " This project now keeps the connector's page rules; its stored pages are counted again."
      : "";
    return {
      connector: { id: existing.id, name: existing.name, type: existing.type },
      linked: true,
      primary,
      pageRulesFromPrimary: false,
      label: what.label,
      message: `Added ${title} for ${what.label}. It was already in Pragnatics, so its data is here at once.${primary ? " It is the project's primary website analytics connector." : ""}${ruled}`,
      ...(aligned ? { pageRulesAligned: aligned } : {}),
    };
  }
  const values = await what.make();
  // A project's website connectors share one set of page rules, so their
  // pages match: a new one copies them. The first one takes the given rules,
  // with the service's hostnames when none are given. The rules are read
  // under the lock below (a change or another add may come meanwhile); this
  // early look only says whether the service's hostnames will be needed,
  // asked here so no lock waits on the service.
  const website = what.type !== "github";
  const early = website && (await hasWebsiteConnector(db, projectId));
  const serviceHostnames =
    website &&
    (early ? !(await projectPageRules(db, projectId)).hostnames.length : !options.hostnames?.length)
      ? await (what.hostnames?.() ?? Promise.resolve([])).catch(() => [])
      : [];
  const config = values.config ?? what.config;
  const { made, primary, filled, fromPrimary } = await db.transaction(async (tx) => {
    // The project's page rules (and those linked to them) may change: a
    // first website connector sets them, hostnames may be filled.
    if (website) {
      const { projectIds } = await linkedRuleConnectors(tx, projectId);
      await lockPageRules(tx, projectIds, "exclusive");
      // Who keeps them, read again under the locks: a project linked meanwhile counts.
      const locked = await linkedRuleConnectors(tx, projectId);
      if (locked.projectIds.some((id) => !projectIds.includes(id)))
        throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
    }
    const fromPrimary = await hasWebsiteConnector(tx, projectId);
    const pageRules = fromPrimary
      ? pageRulesOf(await projectPageRules(tx, projectId))
      : {
          ...DEFAULT_PAGE_KEY_SETTINGS,
          ...checkPageRules(
            Object.fromEntries(
              (["queryAllowlist", "lowercasePaths", "mergeSlashes", "mergeHostnames"] as const)
                .filter((k) => options[k] !== undefined)
                .map((k) => [k, options[k]]),
            ),
          ),
          hostnames: options.hostnames?.length
            ? addHosts([], options.hostnames.map(hostnameOf))
            : serviceHostnames,
        };
    // The project's connectors have no hostnames yet (an ad network came
    // first): this service's fill them, for the project's other connectors
    // too, whose stored pages are then counted again.
    const serviceFill =
      fromPrimary && website && !pageRules.hostnames.length ? serviceHostnames : [];
    await lockConnectorNames(tx);
    // The project's row lock (linkConnector takes it too): two adds to one
    // project take turns, so both can't take the same name.
    const [project] = await tx
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    // Every connector that keeps the project's rules (and those of projects
    // sharing one of them), locked; only the empty ones are filled, and a
    // shared one only when the caller may change it everywhere.
    let fillOthers: string[] = [];
    let filled: AddResult["hostnamesFilled"];
    if (serviceFill.length) {
      const linked = await linkedRuleConnectors(tx, projectId);
      const empty = linked.connectorIds.length
        ? await tx
            .select({ id: connectors.id })
            .from(connectors)
            .where(
              and(
                inArray(connectors.id, linked.connectorIds),
                sql`cardinality(${connectors.hostnames}) = 0`,
              ),
            )
            .orderBy(connectors.id)
            .for("update")
        : [];
      const shared = linked.projectIds.length > 1;
      if (
        empty.length &&
        (!shared || (await options.mayChangeShared?.(tx, linked.connectorIds)) === true)
      ) {
        fillOthers = serviceFill;
        filled = {
          hostnames: serviceFill,
          connectorIds: empty.map((e) => e.id),
          projectIds: linked.projectIds,
        };
      }
    }
    if (fillOthers.length) pageRules.hostnames = fillOthers;
    const base = values.name ?? defaultName(project?.name ?? "", what.type);
    let name = base;
    if (options.name) await assertNameFree(tx, [projectId], name, null);
    else
      for (let n = 2; await nameTakenIn(tx, [projectId], name, null); n++) name = numbered(base, n);
    const [made] = await tx
      .insert(connectors)
      .values({
        ...(values.id ? { id: values.id } : {}),
        type: what.type,
        name,
        config,
        visitDefinition: values.visitDefinition,
        saltPeriod: values.saltPeriod,
        sourceKey: key,
        ...pageRules,
      })
      .returning();
    if (!made) throw new PragnaticsError("Could not make the connector");
    if (fillOthers.length)
      await tx
        .update(connectors)
        .set({
          hostnames: fillOthers,
          pageKeysRecount: { requestedAt: new Date().toISOString() },
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(connectors.id, filled?.connectorIds ?? []),
            sql`cardinality(${connectors.hostnames}) = 0`,
          ),
        );
    const { primary } = await linkConnector(tx, projectId, made.id, linkOptions);
    if (what.plain) await saveCredential(tx, made.id, projectId, secretFor(what.plain, secretKey));
    return { made, primary, filled, fromPrimary };
  });
  return {
    connector: { id: made.id, name: made.name, type: made.type },
    linked: false,
    primary,
    pageRulesFromPrimary: fromPrimary && what.type !== "github",
    label: what.label,
    message: `Added ${title} for ${what.label}. ${FIRST_SYNC[what.type]}${primary ? " It is the project's primary website analytics connector." : ""}`,
    ...(filled ? { hostnamesFilled: filled } : {}),
  };
}

/** Whether the project has a website connector (anything but GitHub): its page rules are set. */
export async function hasWebsiteConnector(db: Pick<Db, "select">, projectId: string) {
  const [row] = await db
    .select({ id: connectors.id })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), ne(connectors.type, "github")))
    .limit(1);
  return row !== undefined;
}
