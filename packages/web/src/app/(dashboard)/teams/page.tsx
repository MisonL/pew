"use client";

import { useCallback, useId, useState } from "react";
import useSWR from "swr";
import { fetcher } from "@/lib/fetcher";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  Users,
  Plus,
  LogIn,
  LogOut,
  Trash2,
  ChevronRight,
  UserPlus,
} from "lucide-react";
import { ConfirmDialog, useConfirm } from "@/components/ui/confirm-dialog";
import { ErrorBanner } from "@/components/ui/error-banner";
import { failedToLoad } from "@/lib/fetch-state";
import { Button } from "@nocoo/basalt/components/button";
import { Empty } from "@nocoo/basalt/components/empty";
import { Input } from "@nocoo/basalt/components/input";
import { Label } from "@nocoo/basalt/components/label";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { MessageBanner, type MessageBannerMsg } from "@/components/ui/message-banner";
import { InviteDialog, useInviteDialog } from "@/components/teams/invite-dialog";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Team {
  id: string;
  name: string;
  slug: string;
  invite_code: string;
  created_by: string;
  member_count: number;
  logoUrl: string | null;
  /** The caller's membership role for this team (from team_members). */
  role?: string | null;
}

// ---------------------------------------------------------------------------
// TeamLogo — displays logo (display-only, no editing on list page)
// ---------------------------------------------------------------------------

function TeamLogo({ team }: { team: Team }) {
  const hasLogo = !!team.logoUrl;

  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent text-muted-foreground overflow-hidden">
      {hasLogo ? (
        // biome-ignore lint/performance/noImgElement: user-supplied image URL, not amenable to next/image domain allowlist -- external team logos
        <img
          src={team.logoUrl as string}
          alt={`${team.name} logo`}
          className="h-9 w-9 object-cover"
        />
      ) : (
        <Users className="h-4 w-4" strokeWidth={1.5} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// TeamCard — simplified team card (display only, editing on detail page)
// ---------------------------------------------------------------------------

function TeamCard({
  team,
  currentUserId,
  onMessage,
  onRefresh,
}: {
  team: Team;
  currentUserId: string | null;
  onMessage: (msg: { type: "success" | "error"; text: string }) => void;
  onRefresh: () => void;
}) {
  // Prefer the membership role the teams API already sent (it is read from
  // team_members). Deriving ownership from the session compared an id that is
  // null until the session resolves, so a sole owner briefly saw "Leave" —
  // and DELETE /api/teams/:id deletes the whole team for a sole owner.
  const isOwner = team.role !== undefined && team.role !== null
    ? team.role === "owner"
    : currentUserId !== null && currentUserId === team.created_by;
  const roleResolved = team.role !== undefined || currentUserId !== null;
  // The admin list includes teams the viewer does not belong to (`role:
  // null`). Leave and the detail page both answer 403 for them, so the card
  // must not offer either.
  const isMember = team.role !== undefined ? team.role !== null : true;
  const hasOtherMembers = team.member_count > 1;

  const { confirm, dialogProps } = useConfirm();
  const { openInviteDialog, dialogProps: inviteDialogProps } = useInviteDialog();

  // -------------------------------------------------------------------------
  // Leave team
  // -------------------------------------------------------------------------

  const handleLeave = async () => {
    const confirmed = await confirm({
      title: isOwner ? "Delete team?" : "Leave team?",
      description: isOwner
        ? "This will permanently delete the team and all its data. This action cannot be undone."
        : "You will be removed from this team. You can rejoin if you have a valid invite code.",
      confirmLabel: isOwner ? "Delete" : "Leave",
      variant: "destructive",
    });
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/teams/${team.id}`, { method: "DELETE" });
      if (res.ok) {
        onMessage({ type: "success", text: isOwner ? "Team deleted." : "Left team." });
        onRefresh();
      } else {
        const data = await res.json().catch(() => ({}));
        onMessage({
          type: "error",
          text: (data as { error?: string }).error ?? "Failed to leave team.",
        });
      }
    } catch {
      onMessage({ type: "error", text: "Network error." });
    }
  };

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <div className="rounded-xl bg-secondary p-4">
      {/* Header row */}
      <div className="flex items-center gap-3">
        <TeamLogo team={team} />
        <div className="flex-1 min-w-0">
          {/* Team name — link to detail page (members only) */}
          {isMember ? (
            <Link
              href={`/teams/${team.id}`}
              className="text-sm font-medium text-foreground truncate block hover:text-primary transition-colors"
            >
              {team.name}
            </Link>
          ) : (
            <span className="text-sm font-medium text-foreground truncate block">
              {team.name}
            </span>
          )}
          {/* Member count */}
          <p className="text-xs text-muted-foreground">
            {team.member_count} member{team.member_count !== 1 ? "s" : ""}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {/* Invite button (owner only) */}
          {isOwner && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => openInviteDialog(team.name, team.invite_code)}
              aria-label="Invite members"
            >
              <UserPlus className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span className="hidden sm:inline">Invite</span>
            </Button>
          )}
          {/* Leave/delete button — hidden for owner when other members exist */}
          {isMember && !(isOwner && hasOtherMembers) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleLeave}
              disabled={!roleResolved}
              className={isOwner ? "hover:bg-basalt-destructive/10 hover:text-basalt-destructive" : undefined}
              aria-label={isOwner ? "Delete team" : "Leave team"}
            >
              {isOwner ? (
                <>
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span className="hidden sm:inline">Delete</span>
                </>
              ) : (
                <>
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.5} />
                  <span className="hidden sm:inline">Leave</span>
                </>
              )}
            </Button>
          )}
          {/* Navigate to detail */}
          {isMember && (
            <Link
              href={`/teams/${team.id}`}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              title="View team"
            >
              <span>Details</span>
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </Link>
          )}
        </div>
      </div>

      {/* Dialogs */}
      <ConfirmDialog {...dialogProps} />
      <InviteDialog {...inviteDialogProps} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Teams Page
// ---------------------------------------------------------------------------

export default function TeamsPage() {
  const { data: teamsData, mutate: mutateTeams, error: teamsError, isLoading: teamsLoading } = useSWR<{ teams: Team[] }>(
    "/api/teams",
    fetcher,
  );
  const teams = teamsData?.teams ?? [];
  // A failed load is not "no teams": the empty state below told a member of
  // several teams that they belonged to none whenever /api/teams answered 500.
  const teamsFailed = failedToLoad(teamsData, teamsError);
  // …and neither is a load still in flight: the first frame rendered the same
  // "You're not in any teams yet." until the response landed.
  const teamsPending = teamsLoading && teamsData === undefined && teamsError === undefined;
  const [showCreateTeam, setShowCreateTeam] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [showJoinTeam, setShowJoinTeam] = useState(false);
  const [inviteCode, setInviteCode] = useState("");
  const [joiningTeam, setJoiningTeam] = useState(false);
  const [teamMessage, setTeamMessage] = useState<MessageBannerMsg | null>(null);
  const uid = useId();
  const newTeamNameId = `${uid}-new-team-name`;
  const inviteCodeId = `${uid}-invite-code`;
  const { data: session } = useSession();
  const currentUserId = session?.user?.id ?? null;

  const fetchTeams = useCallback(() => {
    void mutateTeams();
  }, [mutateTeams]);

  // ---------------------------------------------------------------------------
  // Create team
  // ---------------------------------------------------------------------------

  const handleCreateTeam = async () => {
    // Enter in the input still fires while the request is in flight (only the
    // Button renders `disabled`), and the server has no dedupe on team names:
    // two Enters used to create two identical teams.
    if (creatingTeam) return;
    if (!newTeamName.trim()) return;
    setCreatingTeam(true);
    setTeamMessage(null);

    try {
      const res = await fetch("/api/teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newTeamName.trim() }),
      });

      if (res.ok) {
        setNewTeamName("");
        setShowCreateTeam(false);
        setTeamMessage({ type: "success", text: "Team created!" });
        fetchTeams();
      } else {
        const data = await res.json().catch(() => ({}));
        setTeamMessage({
          type: "error",
          text: (data as { error?: string }).error ?? "Failed to create team.",
        });
      }
    } catch {
      setTeamMessage({ type: "error", text: "Network error." });
    } finally {
      setCreatingTeam(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Join team
  // ---------------------------------------------------------------------------

  const handleJoinTeam = async () => {
    // Same Enter bypass as handleCreateTeam; /api/teams/join is not idempotent
    // from this side, so the guard has to live here.
    if (joiningTeam) return;
    if (!inviteCode.trim()) return;
    setJoiningTeam(true);
    setTeamMessage(null);

    try {
      const res = await fetch("/api/teams/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invite_code: inviteCode.trim() }),
      });

      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { warning?: unknown };
        setInviteCode("");
        setShowJoinTeam(false);
        setTeamMessage(typeof data.warning === "string" && data.warning.length > 0
          ? { type: "warning", text: `Joined team! ${data.warning}` }
          : { type: "success", text: "Joined team!" });
        fetchTeams();
      } else {
        const data = await res.json().catch(() => ({}));
        setTeamMessage({
          type: "error",
          text: (data as { error?: string }).error ?? "Failed to join team.",
        });
      }
    } catch {
      setTeamMessage({ type: "error", text: "Network error." });
    } finally {
      setJoiningTeam(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="max-w-3xl space-y-8">
      <PageHeader
        title="Teams"
        description="Create or join teams to share usage data with your group."
      />

      {/* Teams Section */}
      <section>
        <div className="flex items-center justify-between mb-3">
          <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Users className="h-4 w-4" strokeWidth={1.5} />
            Your Teams
          </h2>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setShowJoinTeam(!showJoinTeam);
                setShowCreateTeam(false);
              }}
            >
              <LogIn className="h-3.5 w-3.5" strokeWidth={1.5} />
              Join
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setShowCreateTeam(!showCreateTeam);
                setShowJoinTeam(false);
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              Create
            </Button>
          </div>
        </div>

        {/* Team message */}
        <MessageBanner message={teamMessage} className="mb-3" />

        {/* Create team form */}
        {showCreateTeam && (
          <div className="rounded-xl bg-secondary p-4 mb-3">
            <Label htmlFor={newTeamNameId}>Team Name</Label>
            <div className="mt-1.5 flex gap-2">
              <Input
                id={newTeamNameId}
                type="text"
                value={newTeamName}
                onChange={(e) => setNewTeamName(e.target.value)}
                placeholder="My Team"
                maxLength={64}
                className="min-w-0 flex-1"
                onKeyDown={(e) => e.key === "Enter" && handleCreateTeam()}
              />
              <Button
                type="button"
                onClick={handleCreateTeam}
                disabled={creatingTeam || !newTeamName.trim()}
                loading={creatingTeam}
                icon={<Plus strokeWidth={1.5} />}
                className="shrink-0"
              >
                {creatingTeam ? "Creating..." : "Create"}
              </Button>
            </div>
          </div>
        )}

        {/* Join team form */}
        {showJoinTeam && (
          <div className="rounded-xl bg-secondary p-4 mb-3">
            <Label htmlFor={inviteCodeId}>Invite Code</Label>
            <div className="mt-1.5 flex gap-2">
              <Input
                id={inviteCodeId}
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="e.g. abc12345"
                maxLength={32}
                className="min-w-0 flex-1 font-mono"
                onKeyDown={(e) => e.key === "Enter" && handleJoinTeam()}
              />
              <Button
                type="button"
                onClick={handleJoinTeam}
                disabled={joiningTeam || !inviteCode.trim()}
                loading={joiningTeam}
                icon={<LogIn strokeWidth={1.5} />}
                className="shrink-0"
              >
                {joiningTeam ? "Joining..." : "Join"}
              </Button>
            </div>
          </div>
        )}

        {/* Teams list */}
        {teamsPending ? (
          <div className="space-y-2" role="status" aria-busy="true" aria-label="Loading teams">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-basalt-card bg-basalt-secondary" />
            ))}
          </div>
        ) : teamsFailed ? (
          <ErrorBanner
            messagePrefix="Failed to load teams"
            error={teamsError instanceof Error ? teamsError.message : "Request failed"}
          />
        ) : teams.length === 0 ? (
          <Empty
            title="You're not in any teams yet."
            description="Create one or join with an invite code."
            className="rounded-basalt-card bg-basalt-secondary p-6"
          />
        ) : (
          <div className="space-y-2">
            {teams.map((team) => (
              <TeamCard
                key={team.id}
                team={team}
                currentUserId={currentUserId}
                onMessage={setTeamMessage}
                onRefresh={fetchTeams}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
