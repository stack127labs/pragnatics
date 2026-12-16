// /p/SLUG/groups/GROUP_ID: one page group, in a connector page's frame: on
// the left back to Page groups, its name with a pencil beside it (admins and
// managers; it opens the setup pop-up, setup.tsx, where pages and rules
// change), its page count and rules under it; on the right the range and
// Compare controls, where every page has them (analytics/controls.tsx); then
// the group's dashboard (dashboard.tsx). The name and both lines under it are
// one line each in every state, so the controls under them never move.

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowLeft, Pencil } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { EditorPage } from "../../components/manage/Manage.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import type { Project } from "../../lib/api.ts";
import { groupRuleLine, groupSummary, groupsQuery, type PageGroup } from "../../lib/page-groups.ts";
import { useProjects } from "../../lib/projects.ts";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { ListState } from "../account-parts.tsx";
import { GroupDashboard } from "./dashboard.tsx";
import { useCanEdit } from "./parts.tsx";

const loadGroupSetup = () => import("./setup.tsx");
const GroupSetup = lazy(() => loadGroupSetup().then((m) => ({ default: m.GroupSetup })));

export function GroupPage() {
  const { slug, groupId } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  if (!project || !groupId) return null;
  return <Group key={`${project.id} ${groupId}`} project={project} groupId={groupId} />;
}

function Group({ project, groupId }: { project: Project; groupId: string }) {
  const groups = useQuery(groupsQuery(project.id));
  const group = groups.data?.groups.find((g) => g.id === groupId);
  const back = { to: "/p/$slug/groups", params: { slug: project.slug } } as const;

  useEffect(() => {
    if (group) document.title = `${group.name} · Page groups · ${project.name} · ${APP_NAME}`;
  }, [group, project.name]);

  if (!group)
    return (
      <EditorPage back={back} backLabel="Page groups" title="Page group">
        <ListState query={groups} what="the page group" empty={null}>
          <EmptyStatePresentational
            title="Group removed"
            description="This page group isn't in the project any more."
          />
        </ListState>
      </EditorPage>
    );
  return <GroupScreen project={project} group={group} />;
}

function GroupScreen({ project, group }: { project: Project; group: PageGroup }) {
  const canEdit = useCanEdit(project);
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [setupLoaded, setSetupLoaded] = useState(false);
  const openEdit = () => {
    setSetupLoaded(true);
    setEditing(true);
  };
  const preloadSetup = () => void loadGroupSetup();
  // Only the rules on the page; the counts by how pages got in in its tooltip.
  const summary = groupSummary(group);
  const ruleLine = groupRuleLine(group);
  const back = { to: "/p/$slug/groups", params: { slug: project.slug } } as const;

  // The same frame as a connector's page (connector-data.tsx), so the
  // controls on the right of the heading sit where they sit there.
  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <GroupDashboard
        project={project}
        group={group}
        canEdit={canEdit}
        onEdit={openEdit}
        heading={
          <>
            <Link
              {...back}
              className="mb-2.5 inline-flex max-w-full items-center gap-1.5 self-start rounded-sm text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
            >
              <ArrowLeft size={14} aria-hidden />
              Page groups
            </Link>
            <div className="flex min-w-0 items-center gap-1">
              <h1
                title={group.name}
                className="min-w-0 truncate text-2xl tracking-tight text-foreground"
              >
                {group.name}
              </h1>
              {canEdit && (
                <button
                  type="button"
                  aria-label="Edit group"
                  title="Edit group"
                  onMouseEnter={preloadSetup}
                  onFocus={preloadSetup}
                  onClick={openEdit}
                  className="grid size-8 shrink-0 place-items-center rounded-md text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
                >
                  <Pencil size={15} aria-hidden />
                </button>
              )}
            </div>
            {/* One line, cut short with "…", so the controls under the
                heading on a narrow page never move down. The page count is
                the first chip under it (dashboard.tsx). */}
            <div className="flex min-w-0 items-center gap-1.5">
              <p title={summary} className="min-w-0 truncate text-xs text-foreground-lighter">
                {ruleLine}
              </p>
              {summary !== ruleLine && (
                <InfoTip label="About this group's pages" className="shrink-0">
                  {summary}
                </InfoTip>
              )}
            </div>
          </>
        }
      />
      {canEdit && (setupLoaded || editing) && (
        <Suspense fallback={null}>
          <GroupSetup
            project={project}
            group={group}
            open={editing}
            onOpenChange={setEditing}
            onDeleted={() =>
              void navigate({ to: "/p/$slug/groups", params: { slug: project.slug } })
            }
          />
        </Suspense>
      )}
    </PageContainer>
  );
}
