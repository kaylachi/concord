# Account lifecycle: stranded accounts, leaving and deletion

In Concord, user accounts exist to belong to at least one workspace. Whenever a membership change leaves an account with zero workspace memberships ("stranded"), Concord deletes that user account automatically in the same transaction (`Auth.dropStranded` in `services/api/src/auth.ts`).

This behaviour is intentional — Concord has no workspace-less landing state — but it can surprise users and affects connected Google accounts and pending password-reset links.

## Event → effect reference

| Event | User account (`users`) | Credentials & Google link (`credentials`) | Memberships (`memberships`) | Sessions (`sessions`) | Sign-off notes & audit history (workspace DB) |
|---|---|---|---|---|---|
| **Removed from a workspace, still in another workspace** (`DELETE /api/org/members/:userId`) | Kept. | Kept (password and Google link unchanged). | Membership for that workspace deleted; other workspaces kept. | Sessions bound to the removed workspace deleted via `ON DELETE CASCADE`; sessions in other workspaces kept. | Kept verbatim (`author` stores `"Name <email>"` text, not a foreign key to `control.db`). |
| **Removed from their last workspace** (`DELETE /api/org/members/:userId`) | **Deleted automatically** by `dropStranded()`. | **Deleted** (`ON DELETE CASCADE`) — both password hash and Google OAuth subject link are erased; any unused password-reset tokens are also deleted. | Last membership deleted. | All sessions deleted. | Kept verbatim in that workspace's database (`orgs/<orgId>.db`). |
| **User leaves a workspace** (`DELETE /api/org/members/:selfId`) | Kept (Concord refuses self-removal from a user's only workspace: *"You cannot leave your only workspace. Join another first."*). | Kept. | Membership for that workspace deleted; remaining workspace memberships kept. | Sessions bound to the left workspace deleted; sessions in other workspaces kept. | Kept verbatim in the left workspace's database. |
| **Workspace deleted, member belongs to another workspace** (`DELETE /api/org`) | Kept. | Kept. | Membership for the deleted workspace deleted (`ON DELETE CASCADE`); other workspaces kept. | Sessions for the deleted workspace deleted; other workspace sessions kept. | Deleted with the workspace database (`orgs/<orgId>.db`); notes in other workspaces untouched. |
| **Workspace deleted, member belongs to no other workspace** (`DELETE /api/org`) | **Deleted automatically** by `dropStranded()`. | **Deleted** (`ON DELETE CASCADE`), including any linked Google account and pending reset tokens. | Deleted with the workspace. | All sessions deleted. | Deleted with the workspace database (`orgs/<orgId>.db`). |
| **Sole owner attempts to leave or be removed / demoted** | Unchanged (request rejected with `400`). | Unchanged. | Unchanged (*"A workspace needs an owner. Make someone else an owner first, or delete the workspace."*). | Unchanged. | Unchanged. |
| **Account created again later (re-invited or new sign-up)** | Brand-new user row with a new `id`. | Must set a new password or sign in with Google again (previous Google link was deleted with the old row). | Only the new workspace membership. | New session created. | Previous workspace sign-off notes remain attributed by historical `"Name <email>"` text only. |

## Why stranded accounts are removed and how Google sign-in is affected

- **Control database isolation:** `users`, `credentials`, `memberships`, `sessions`, `invites`, and `one_time_tokens` live in `control.db` (`services/api/src/schema.ts`). Each `sessions` row has a composite foreign key to `memberships(org_id, user_id) ON DELETE CASCADE`, so ending a membership immediately invalidates every session for that workspace.
- **No orphaned accounts:** Both `Auth.removeMember` and `Auth.deleteOrg` execute:

  ```sql
  DELETE FROM users WHERE id NOT IN (SELECT user_id FROM memberships)
  ```

  inside the same SQLite transaction. Because `credentials` and `one_time_tokens` reference `users(id) ON DELETE CASCADE`, deleting the `users` row also removes:
  - the scrypt password hash,
  - the Google OAuth subject link (`kind = 'google'`), and
  - any unused password-reset links for that user.
- **Effect on Google sign-in:** If a user whose only workspace was deleted (or who was removed from their only workspace) later tries to sign in with Google:
  - Under `CONCORD_SIGNUP=open`, Google sign-in treats them as a brand-new user and creates a fresh empty workspace rather than restoring their prior membership.
  - Under `CONCORD_SIGNUP=code`, Google sign-in fails with `signup_code` unless they accept a new invitation link or enter a new one-time sign-up code (see [`google-signin.md`](./google-signin.md)).

## What is kept in workspace books

Each workspace stores its books in a separate SQLite file (`orgs/<orgId>.db`, see [`tenancy.md`](./tenancy.md)). Records such as break sign-off notes, register imports, and corporate action entries store the actor's display string (`"Name <email>"`) captured at the time of the action (`services/api/src/api.ts`), not a foreign key into `control.db`.

Consequently:

- Removing a member from a surviving workspace does **not** erase or anonymise their past sign-off notes or audit-pack history (see [`signoff.md`](./signoff.md)).
- Deleting an entire workspace removes `orgs/<orgId>.db` completely, including every watched asset, register, journal, instruction, reconciliation run, and sign-off note in that workspace. Export an audit pack first if those records must be retained.

## What workspace owners should tell members first

Before removing a member or deleting a workspace, an owner should notify affected members:

1. **Check whether they belong to another workspace.** If this is their only Concord workspace, removing them or deleting the workspace will also delete their Concord account, password, and Google sign-in link immediately.
2. **Invite them to a replacement workspace first if they need continuity.** Adding a member to another workspace before removing them from the old one keeps their account, password, and Google link intact (and lets them use the **Leave** button themselves).
3. **Export audit packs before deleting a workspace.** Workspace deletion permanently destroys `orgs/<orgId>.db` and cannot be undone.
4. **Transfer ownership before leaving.** A workspace cannot be left without an owner; promote another member to **Owner** in **Settings → Team** first (see [`roles.md`](./roles.md) and [`invitations.md`](./invitations.md)).

## Cross-references to Settings help text

The **Settings** screen (`apps/web/src/Settings.tsx`) surfaces these lifecycle rules directly next to each destructive action:

- **Settings → Team → Remove member (`TeamSection`):** *"Their account will be deleted if they belong to no other workspace."*
- **Settings → Team → Leave (`TeamSection`):** Only shown when the signed-in user belongs to more than one workspace (`me.orgs.length > 1`); otherwise the API enforces *"You cannot leave your only workspace. Join another first."*
- **Settings → Workspace → Delete workspace (`Workspace`):** *"Deleting the workspace removes every watched asset, register, journal, instruction, reconciliation and sign-off in it, and the accounts of people who belong to no other workspace. It cannot be undone."*
- **Settings → Your account → Display name (`Account`):** *"Past sign-offs keep the name they were signed with."*
