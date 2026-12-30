"use client";

/**
 * Team page — members, pending invites, invite form.
 *
 * Backed by the existing /api/team/* routes:
 *   GET    /api/team/members          list (any active member)
 *   DELETE /api/team/members?userId=  remove (manage:team)
 *   GET    /api/team/invite           pending invites (manage:team)
 *   POST   /api/team/invite           invite / resend (manage:team, plan-gated)
 *   DELETE /api/team/invite?email=    revoke invite (manage:team)
 * Seat usage comes from /api/usage (effective limits, trial included).
 * A 402 from invite renders the persistent plan-limit notice with the
 * need-based upgrade target.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Crown,
  Users,
  UserPlus,
  Trash2,
  Mail,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  Lock,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { useRole } from "@/components/dashboard/RoleContext";
import { PLAN_LIMITS } from "@/lib/plans";
import {
  BILLING_URL,
  PlanLimitNotice,
  parsePlanLimit,
  type PlanLimitInfo,
} from "@/lib/plan-limit-client";

interface Member {
  userId: string;
  name: string | null;
  email: string | null;
  image: string | null;
  role: string;
  status: string;
  invitedAt?: string | null;
  joinedAt?: string | null;
}

interface Invite {
  email: string | null;
  role: string;
  invitedAt?: string | null;
  inviteExpires?: string | null;
  expired?: boolean;
}

type InviteRole = "admin" | "member" | "viewer";

const ROLE_LABEL: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
};

export default function TeamPage() {
  const { plan } = useRole();

  const [members, setMembers] = useState<Member[] | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [currentRole, setCurrentRole] = useState<string | null>(null);
  const [seats, setSeats] = useState<{ used: number; limit: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const [inviting, setInviting] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [planLimit, setPlanLimit] = useState<PlanLimitInfo | null>(null);

  const canManage = currentRole === "owner" || currentRole === "admin";

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [membersRes, invitesRes, usageRes] = await Promise.all([
        fetch("/api/team/members"),
        fetch("/api/team/invite"),
        fetch("/api/usage"),
      ]);
      if (!membersRes.ok) throw new Error("members");
      const membersJson = await membersRes.json();
      const allMembers: Member[] = membersJson.members ?? [];
      setMembers(allMembers);
      setCurrentUserId(membersJson.currentUserId ?? null);
      setCurrentRole(membersJson.currentRole ?? null);

      if (invitesRes.ok) {
        const invitesJson = await invitesRes.json();
        setInvites(invitesJson.invites ?? []);
      } else {
        // Invite list needs manage:team — fall back to pending rows
        // from the members list so everyone still sees who's invited.
        setInvites(
          allMembers
            .filter((m) => m.status === "pending")
            .map((m) => ({ email: m.email, role: m.role, invitedAt: m.invitedAt }))
        );
      }

      if (usageRes.ok) {
        const usageJson = await usageRes.json();
        const meter = (usageJson.meters ?? []).find(
          (m: { key: string }) => m.key === "teamMembers"
        );
        if (meter) setSeats({ used: meter.used, limit: meter.limit });
      }
    } catch {
      setLoadError("Could not load your team. Check your connection and try again.");
    }
  }, []);

  /* eslint-disable react-hooks/set-state-in-effect -- initial load */
  useEffect(() => {
    load();
  }, [load]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const submitInvite = async (inviteEmail: string, inviteRole: InviteRole, resend = false) => {
    setInviting(true);
    setError(null);
    setSuccess(null);
    setPlanLimit(null);
    try {
      const res = await fetch("/api/team/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: inviteEmail, role: inviteRole, ...(resend ? { resend: true } : {}) }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        const planInfo = parsePlanLimit(res.status, j);
        if (planInfo) setPlanLimit(planInfo);
        else setError(j.error ?? "Invite could not be sent.");
        return;
      }
      if (j.emailSent === false) {
        // Invite exists but the email failed — never claim it was sent.
        setError(j.warning ?? "The invite was created, but the email could not be sent. Use Resend to try again.");
      } else {
        setSuccess(
          resend
            ? `Invite re-sent to ${inviteEmail}.`
            : `Invite sent to ${inviteEmail} as ${ROLE_LABEL[inviteRole]}.`
        );
      }
      if (!resend) setEmail("");
      await load();
    } catch {
      setError("Invite could not be sent. Check your connection and try again.");
    } finally {
      setInviting(false);
    }
  };

  const removeMember = async (member: Member) => {
    const label = member.name ?? member.email ?? "this member";
    if (!confirm(`Remove ${label} from the workspace? They will lose access immediately.`)) return;
    setBusyKey(`remove:${member.userId}`);
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch(`/api/team/members?userId=${encodeURIComponent(member.userId)}`, {
        method: "DELETE",
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(j.error ?? "Member could not be removed.");
        return;
      }
      setSuccess(`${label} removed from the workspace.`);
      await load();
    } catch {
      setError("Member could not be removed. Check your connection and try again.");
    } finally {
      setBusyKey(null);
    }
  };

  const revokeInvite = async (invite: Invite) => {
    if (!invite.email) return;
    if (!confirm(`Revoke the pending invite for ${invite.email}?`)) return;
    setBusyKey(`revoke:${invite.email}`);
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch(`/api/team/invite?email=${encodeURIComponent(invite.email)}`, {
        method: "DELETE",
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(j.error ?? "Invite could not be revoked.");
        return;
      }
      setSuccess(`Invite for ${invite.email} revoked.`);
      await load();
    } catch {
      setError("Invite could not be revoked. Check your connection and try again.");
    } finally {
      setBusyKey(null);
    }
  };

  const activeMembers = (members ?? []).filter((m) => m.status === "active");
  // Seat limit from /api/usage (trial-aware); fall back to the plan's
  // limit so a Free/Starter owner always sees the honest upgrade gate
  // instead of an invite form the server would reject.
  const seatLimit = seats?.limit ?? PLAN_LIMITS[plan].teamMembers;
  const ownerOnly = seatLimit <= 1;
  const seatsFull = seats !== null && seats.limit > 1 && seats.used >= seats.limit;

  return (
    <div className="space-y-6 max-w-3xl">
      {/* Header */}
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--color-primary)]/10 text-[var(--color-primary)]">
          <Users className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-bold text-[var(--color-foreground)]">Team</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            People with access to this workspace
            {seats && seats.limit > 1
              ? ` — ${seats.used} of ${seats.limit} seats used (owner included).`
              : "."}
          </p>
        </div>
      </div>

      {planLimit && (
        <PlanLimitNotice info={planLimit} onDismiss={() => setPlanLimit(null)} />
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-lg bg-red-50 dark:bg-red-950 border border-red-200 px-4 py-3 text-sm text-red-600">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />{error}
          <button className="ml-auto" onClick={() => setError(null)} aria-label="Dismiss error">✕</button>
        </div>
      )}
      {success && (
        <div role="status" className="flex items-center gap-2 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 px-4 py-3 text-sm text-green-700">
          <CheckCircle2 className="h-4 w-4 flex-shrink-0" />{success}
          <button className="ml-auto" onClick={() => setSuccess(null)} aria-label="Dismiss message">✕</button>
        </div>
      )}

      {loadError ? (
        <Card>
          <CardContent className="py-8 text-center space-y-3">
            <p role="alert" className="text-sm text-red-600">{loadError}</p>
            <Button variant="outline" onClick={load}>Retry</Button>
          </CardContent>
        </Card>
      ) : members === null ? (
        <p className="flex items-center gap-2 text-sm text-[var(--color-muted-foreground)]" role="status">
          <Spinner size="sm" label="" /> Loading team…
        </p>
      ) : (
        <>
          {/* Members */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <Users className="h-4 w-4" /> Members
                <Badge variant="outline" className="text-xs">{activeMembers.length}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <div className="divide-y divide-[var(--color-border)]">
                {activeMembers.map((m) => (
                  <div key={m.userId} className="flex items-center gap-3 px-5 py-3.5">
                    <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-primary)]/10 text-sm font-bold text-[var(--color-primary)] flex-shrink-0">
                      {(m.name ?? m.email ?? "?").charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5 text-sm font-medium text-[var(--color-foreground)] truncate">
                        {m.name ?? m.email ?? "Member"}
                        {m.role === "owner" && (
                          <Crown className="h-3.5 w-3.5 text-yellow-500 flex-shrink-0" aria-label="Owner" />
                        )}
                        {m.userId === currentUserId && (
                          <span className="text-xs text-[var(--color-muted-foreground)]">(you)</span>
                        )}
                      </p>
                      {m.email && m.name && (
                        <p className="text-xs text-[var(--color-muted-foreground)] truncate">{m.email}</p>
                      )}
                    </div>
                    <Badge variant="outline" className="text-xs flex-shrink-0">
                      {ROLE_LABEL[m.role] ?? m.role}
                    </Badge>
                    {canManage && m.userId !== currentUserId && m.role !== "owner" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => removeMember(m)}
                        disabled={busyKey === `remove:${m.userId}`}
                        className="h-8 w-8 p-0 text-[var(--color-muted-foreground)] hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950 flex-shrink-0"
                        title={`Remove ${m.name ?? m.email ?? "member"}`}
                        aria-label={`Remove ${m.name ?? m.email ?? "member"}`}
                      >
                        {busyKey === `remove:${m.userId}` ? (
                          <Spinner size="sm" label="" />
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </Button>
                    )}
                  </div>
                ))}
                {activeMembers.length === 0 && (
                  <p className="px-5 py-6 text-sm text-[var(--color-muted-foreground)]">
                    No active members found.
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Pending invites */}
          {invites.length > 0 && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <Mail className="h-4 w-4" /> Pending invites
                  <Badge variant="outline" className="text-xs">{invites.length}</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <div className="divide-y divide-[var(--color-border)]">
                  {invites.map((invite, i) => (
                    <div key={`${invite.email ?? "invite"}-${i}`} className="flex items-center gap-3 px-5 py-3.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-[var(--color-foreground)] truncate">
                          {invite.email ?? "Invited member"}
                        </p>
                        <p className="text-xs text-[var(--color-muted-foreground)]">
                          Invited as {ROLE_LABEL[invite.role] ?? invite.role}
                          {invite.expired
                            ? " · invite expired"
                            : invite.inviteExpires
                              ? ` · expires ${new Date(invite.inviteExpires).toLocaleDateString()}`
                              : ""}
                        </p>
                      </div>
                      {invite.expired && <Badge variant="destructive" className="text-xs flex-shrink-0">Expired</Badge>}
                      {canManage && invite.email && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => submitInvite(invite.email as string, (invite.role as InviteRole) || "member", true)}
                            disabled={inviting}
                            className="gap-1.5 text-xs flex-shrink-0"
                            title={`Resend invite to ${invite.email}`}
                          >
                            <RefreshCw className="h-3.5 w-3.5" /> Resend
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => revokeInvite(invite)}
                            disabled={busyKey === `revoke:${invite.email}`}
                            className="h-8 w-8 p-0 text-[var(--color-muted-foreground)] hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950 flex-shrink-0"
                            title={`Revoke invite for ${invite.email}`}
                            aria-label={`Revoke invite for ${invite.email}`}
                          >
                            {busyKey === `revoke:${invite.email}` ? (
                              <Spinner size="sm" label="" />
                            ) : (
                              <Trash2 className="h-4 w-4" />
                            )}
                          </Button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Invite form / plan gate */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base flex items-center gap-2">
                <UserPlus className="h-4 w-4" /> Invite a teammate
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!canManage ? (
                <p className="text-sm text-[var(--color-muted-foreground)]">
                  Only workspace owners and admins can invite teammates.
                </p>
              ) : ownerOnly ? (
                <div className="space-y-3 text-center py-4">
                  <Lock className="h-8 w-8 mx-auto text-[var(--color-border)]" />
                  <p className="text-sm text-[var(--color-muted-foreground)]">
                    Team invites are not included on your{" "}
                    <span className="font-semibold capitalize">{plan}</span> plan — this
                    workspace is owner-only. Growth includes you plus 1 teammate
                    (owner + 1), Pro includes you plus 5 (owner + 5).
                  </p>
                  <Link href={BILLING_URL}>
                    <Button size="sm" className="gap-2">
                      <UserPlus className="h-3.5 w-3.5" /> Upgrade to invite
                    </Button>
                  </Link>
                </div>
              ) : (
                <form
                  className="space-y-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (email.trim()) submitInvite(email.trim(), role);
                  }}
                >
                  {seatsFull && (
                    <p className="text-sm text-amber-700 dark:text-amber-300">
                      All {seats?.limit} seats are used (active members + pending invites).{" "}
                      <Link href={BILLING_URL} className="font-semibold underline">
                        Upgrade for more seats
                      </Link>{" "}
                      or remove a member / revoke an invite first.
                    </p>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="team-invite-email" className="text-xs">Email address</Label>
                      <Input
                        id="team-invite-email"
                        type="email"
                        required
                        placeholder="teammate@example.com"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        disabled={inviting}
                        className="h-9"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="team-invite-role" className="text-xs">Role</Label>
                      <select
                        id="team-invite-role"
                        value={role}
                        onChange={(e) => setRole(e.target.value as InviteRole)}
                        disabled={inviting}
                        className="h-9 rounded-md border border-[var(--color-border)] bg-[var(--color-card)] px-2 text-sm text-[var(--color-foreground)]"
                      >
                        <option value="admin">Admin</option>
                        <option value="member">Member</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    Admins can manage the team and workspace settings. Only the
                    owner can manage billing. Members can edit data. Viewers are
                    read-only. Invites expire after 72 hours.
                  </p>
                  <Button
                    type="submit"
                    size="sm"
                    loading={inviting}
                    loadingText="Sending invite…"
                    disabled={!email.trim()}
                    className="gap-2"
                  >
                    <Mail className="h-3.5 w-3.5" /> Send invite
                  </Button>
                </form>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
