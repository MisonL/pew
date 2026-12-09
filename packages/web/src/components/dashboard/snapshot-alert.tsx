"use client";

import Link from "next/link";
import { Button } from "@nocoo/basalt/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@nocoo/basalt/components/dialog";
import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import { useAdmin } from "@/hooks/use-admin";
import { useRestoreDialogFocus } from "@/lib/restore-dialog-focus";
import { useSeasons, type SeasonListItem } from "@/hooks/use-seasons";

function SnapshotAlertInner() {
  const { data, loading, error } = useSeasons({ status: "ended" });
  const [dismissed, setDismissed] = useState(false);
  // The alert opens itself, so it has no trigger for Radix to return focus to;
  // dismissing unmounts the dialog and focus would fall to <body>.
  const restoreFocus = useRestoreDialogFocus(true);

  // A failed seasons request renders nothing, which is what "no season is
  // awaiting a snapshot" looks like. Admins missed pending snapshots this way;
  // say the check could not run instead of staying silent. This must sit
  // before the !data guard: a failed request leaves data undefined.
  if (error) {
    return (
      <div role="status" className="rounded-xl bg-basalt-warning-tint px-4 py-3 text-sm text-basalt-foreground">
        Could not check for seasons awaiting a snapshot.{" "}
        <Link href="/admin/seasons" className="underline">
          Open Seasons
        </Link>
        .
      </div>
    );
  }

  if (loading || !data) return null;

  const unsnapshotted = data.seasons.filter((s) => !s.has_snapshot);
  if (unsnapshotted.length === 0) return null;
  if (dismissed) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) setDismissed(true);
      }}
    >
      <DialogContent showCloseButton={false} onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <div className="flex items-center gap-2">
            <div className="flex size-8 items-center justify-center rounded-lg bg-basalt-warning-tint">
              <AlertTriangle className="size-4 text-basalt-warning" strokeWidth={1.5} />
            </div>
            <DialogTitle className="text-lg">Seasons Pending Snapshot</DialogTitle>
          </div>
          <DialogDescription>
            The following ended seasons haven&apos;t been snapshotted yet. Leaderboard
            results are still based on live data.
          </DialogDescription>
        </DialogHeader>

        <ul className="space-y-1.5">
          {unsnapshotted.map((s) => (
            <SeasonRow key={s.id} season={s} />
          ))}
        </ul>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => setDismissed(true)}>
            Dismiss
          </Button>
          <Button size="sm" asChild>
            <Link href="/admin/seasons">Go to Seasons</Link>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SeasonRow({ season }: { season: SeasonListItem }) {
  const endDate = new Date(season.end_date);
  const formatted = endDate.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  return (
    <li className="flex items-center gap-2 text-sm text-basalt-foreground">
      <span className="size-1.5 shrink-0 rounded-full bg-basalt-warning" />
      <span>
        {season.name}{" "}
        <span className="text-basalt-muted-foreground">(ended {formatted})</span>
      </span>
    </li>
  );
}

export function SnapshotAlert() {
  const { isAdmin, loading } = useAdmin();
  if (loading || !isAdmin) return null;
  return <SnapshotAlertInner />;
}
