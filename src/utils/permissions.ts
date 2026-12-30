export type TurnPermissionIssue = "workspace_trust" | "approval" | null;

const TRUST_PATTERNS = [
  "this workspace has not been trusted",
  "hastrustdialogaccepted",
  "accept the trust dialog",
  "untrusted project",
  "explicitly untrusted",
];

const APPROVAL_PATTERNS = [
  "immediately rejects approval requests",
  "configured to ask a human for approval",
  "permission_denials",
  "haven't granted permission",
  "requires approval",
  "approval required",
  "requested permissions",
  "blocked by permission",
];

export function detectPermissionIssueText(
  error: string | null | undefined,
  stderr: string[] = []
): TurnPermissionIssue {
  const combined = [error ?? "", ...stderr].join("\n").toLowerCase().trim();
  if (!combined) return null;
  if (TRUST_PATTERNS.some((p) => combined.includes(p))) {
    return "workspace_trust";
  }
  if (APPROVAL_PATTERNS.some((p) => combined.includes(p))) {
    return "approval";
  }
  return null;
}
