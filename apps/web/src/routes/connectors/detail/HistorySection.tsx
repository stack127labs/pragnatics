// The History copy card (Umami only).

import { RefreshCw } from "lucide-react";
import type { Connector, Project } from "../../../lib/api.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { FormError } from "../../auth/parts.tsx";
import { SectionTitle } from "../../settings-nav.tsx";
import { HistoryCard, useHistoryCopy } from "../progress.tsx";

// ---------------------------------------------------------------------------
// History copy (Umami only)
// ---------------------------------------------------------------------------

export function HistorySection({
  project,
  connector,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
}) {
  const history = useHistoryCopy(project.id, connector);
  // Services whose regular sync copies their history have nothing to start
  // here: no section.
  if (history.isPending || (history.isSuccess && !history.data.available)) return null;
  return (
    <section aria-labelledby="history-copy-title">
      <SectionTitle>
        <span id="history-copy-title">History copy</span>
      </SectionTitle>
      {history.isError ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the history copy" message={history.error.message} />
            <Button
              type="button"
              variant="default"
              icon={<RefreshCw />}
              onClick={() => void history.refetch()}
            >
              Try again
            </Button>
          </div>
        </Card>
      ) : (
        <HistoryCard
          project={project}
          connector={connector}
          answer={history.data}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}
