// Manage: the frame of a "list of things + one thing's editor" screen, for
// things a project defines itself (Page groups now; Events and Goals later).
// Nothing here knows what the things are.
//
//   ManagePage     the list screen: title, one line on what the things are, the
//                  "New …" button on the right (writers only), then the list
//   ManageList     a card of rows; from md up a header row with the columns'
//                  names, each row a link to the thing's editor: its name, a
//                  muted line under it, its numbers right-aligned in columns of
//                  a fixed width, and a chevron. On phones the numbers go on a
//                  line of their own under the name (`phone`)
//   EditorPage     the editor screen: a back link to the list, the thing's name
//                  (h1) with a muted line under it and its actions on the
//                  right, then its sections
//   EditorSection  a titled card of the editor, an optional control on the
//                  title's right that stays in place whatever the card holds
//
// Notes are quiet (Note look="quiet"): small muted text, no box or icon.

import { Link, type LinkProps } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";

const enter = "animate-in fade-in-0 duration-150 motion-reduce:animate-none";
const pad = "px-4 py-6 md:px-6 md:py-12 xl:px-10";

export function ManagePage({
  title,
  line,
  action,
  children,
}: {
  title: string;
  /** What the things are, in one line. */
  line?: ReactNode;
  /** The "New …" button (writers only). */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PageContainer size="large" className={cn(pad, enter)}>
      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-4 gap-y-3 md:mb-8">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 tabIndex={-1} className="text-2xl tracking-tight text-foreground outline-none">
            {title}
          </h1>
          {line && <p className="text-sm text-foreground-light leading-normal">{line}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </header>
      {children}
    </PageContainer>
  );
}

export interface ManageColumn {
  id: string;
  /** The header's name: "Pages". */
  label: string;
  /** A fixed width (rem), so numbers line up and nothing moves as they change. */
  width: number;
}

export interface ManageRow {
  id: string;
  /** Where the row goes: the thing's editor. */
  link: LinkProps;
  title: string;
  /** A muted line under the name (cut to two lines; whole in its tooltip). */
  detail?: string;
  /** Each column's value, by column id. */
  cells: Record<string, ReactNode>;
  /** The numbers on phones, on one line under the name. */
  phone?: ReactNode;
}

export function ManageList({
  label,
  columns,
  rows,
}: {
  /** For screen readers: "Page groups". */
  label: string;
  columns: ManageColumn[];
  rows: ManageRow[];
}) {
  const template = `minmax(0,1fr) ${columns.map((c) => `${c.width}rem`).join(" ")} 1rem`;
  return (
    <Card className="overflow-hidden">
      <div
        aria-hidden
        className="hidden items-center gap-4 border-b border-default bg-surface-75 px-4 py-2 text-xs text-foreground-lighter md:grid"
        style={{ gridTemplateColumns: template }}
      >
        <span>Name</span>
        {columns.map((c) => (
          <span key={c.id} className="text-right">
            {c.label}
          </span>
        ))}
        <span />
      </div>
      <ul aria-label={label} className="divide-y divide-default">
        {rows.map((row) => (
          <li key={row.id}>
            <Link
              {...row.link}
              className={cn(
                "group grid items-center gap-x-4 gap-y-1 px-4 py-3 text-sm transition-colors hover:bg-surface-200",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground-muted",
                "grid-cols-[minmax(0,1fr)_1rem] md:[grid-template-columns:var(--cols)]",
              )}
              style={{ "--cols": template } as React.CSSProperties}
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-foreground">{row.title}</span>
                {row.detail && (
                  <span
                    title={row.detail}
                    className="line-clamp-2 break-words text-xs text-foreground-lighter leading-4"
                  >
                    {row.detail}
                  </span>
                )}
                {row.phone && (
                  <span className="tabular text-xs text-foreground-light md:hidden">
                    {row.phone}
                  </span>
                )}
              </span>
              {columns.map((c) => (
                <span
                  key={c.id}
                  className="hidden text-right tabular text-foreground-light md:block"
                >
                  {row.cells[c.id]}
                </span>
              ))}
              <ChevronRight
                aria-hidden
                size={16}
                className="text-foreground-muted transition-colors group-hover:text-foreground-light"
              />
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function EditorPage({
  back,
  backLabel,
  title,
  line,
  actions,
  children,
}: {
  /** The list screen. */
  back: LinkProps;
  backLabel: string;
  title: string;
  line?: ReactNode;
  /** Rename, Delete… (writers only). */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PageContainer size="large" className={cn(pad, enter)}>
      <Link
        {...back}
        className="mb-4 inline-flex max-w-full items-center gap-1.5 rounded-sm text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
      >
        <ArrowLeft size={14} aria-hidden />
        {backLabel}
      </Link>
      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-4 gap-y-3 md:mb-8">
        <div className="flex min-w-0 flex-col gap-1">
          <h1
            tabIndex={-1}
            className="break-words text-2xl tracking-tight text-foreground outline-none"
          >
            {title}
          </h1>
          {line && <div className="text-sm text-foreground-light leading-normal">{line}</div>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </header>
      {children}
    </PageContainer>
  );
}

export function EditorSection({
  id,
  title,
  count,
  line,
  action,
  children,
  className,
}: {
  id: string;
  title: string;
  /** Beside the title, muted: "431". */
  count?: ReactNode;
  /** A muted line under the title. */
  line?: ReactNode;
  /** On the title's right, in a fixed place. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-labelledby={id} className={cn("flex min-w-0 flex-col", className)}>
      <div className="mb-3 flex min-h-8 flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={id} className="text-base text-foreground">
            {title}
            {count !== undefined && (
              <span className="ml-2 text-sm text-foreground-lighter tabular">{count}</span>
            )}
          </h2>
          {line && <p className="text-sm text-foreground-lighter leading-normal">{line}</p>}
        </div>
        {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
      </div>
      <Card className="min-w-0 overflow-hidden">{children}</Card>
    </section>
  );
}
