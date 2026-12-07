import {
  INVITATION_PAGE,
  containsPattern,
  type EmailDeliveryRow,
  type InvitationRow,
} from "@/lib/admin/invitation-model";
import { beforeFilter, cursorFor, type Cursor } from "@/lib/data/cursor";
import type { Db } from "@/lib/data/model";

/**
 * The admin invitation list's query. Takes the client it is given: callers
 * check that the viewer is an admin and pass the secret-key client
 * (lib/admin/invitations.ts listInvitations does both).
 */

/** `deliveries` is null when the email history could not be read: unknown, not "none" (REC-08). */
export type InvitationListRow = InvitationRow & { deliveries: EmailDeliveryRow[] | null };

const COLUMNS = "id, email, created_at, accepted_at, accepted_by, revoked_at";
const DELIVERY_COLUMNS = "status, failure_code, created_at, finished_at";

export type InvitationPage = {
  invitations: InvitationListRow[];
  /** The cursor for the next, older page, or null when this page reaches the oldest. */
  older: string | null;
};

/** The secret-key client: invitations have no policies for any other role. */
type AdminDb = Db;

/**
 * One page of invitations, newest first, each with its latest email attempt
 * (one query). Every invitation stays reachable however many there are
 * (REC-06, HLD_REVIEW F07): `query` finds any by part of its address, and
 * `before` pages back through older ones in a stable order (created_at, id).
 * Callers check that the viewer is an admin; listInvitations does.
 */
export async function queryInvitations(
  db: AdminDb,
  { query, before }: { query: string | null; before: Cursor | null },
): Promise<InvitationPage> {
  const page = <Q extends { or: (filter: string) => Q; ilike: (column: string, pattern: string) => Q; limit: (count: number) => Q }>(builder: Q): Q => {
    let q = builder;
    if (query) q = q.ilike("email", containsPattern(query));
    if (before) q = q.or(beforeFilter(before));
    return q.limit(INVITATION_PAGE + 1);
  };
  const withDeliveries = await page(
    db
      .from("invitations")
      .select(`${COLUMNS}, invitation_email_deliveries(${DELIVERY_COLUMNS})`)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .order("created_at", { referencedTable: "invitation_email_deliveries", ascending: false })
      .limit(1, { referencedTable: "invitation_email_deliveries" }),
  );

  let rows: InvitationListRow[];
  if (!withDeliveries.error) {
    rows = withDeliveries.data.map(({ invitation_email_deliveries: deliveries, ...row }) => ({
      ...(row as InvitationRow),
      deliveries: deliveries ?? [],
    }));
  } else {
    // The delivery log could not be read (or does not exist yet while a release
    // rolls out). Membership management must keep working, so fall back to the
    // invitations alone, with their email history marked unknown: never shown
    // as "not sent".
    const { data, error } = await page(
      db.from("invitations").select(COLUMNS).order("created_at", { ascending: false }).order("id", { ascending: false }),
    );
    if (error) throw new Error("Could not load invitations.");
    rows = (data ?? []).map((row) => ({ ...(row as InvitationRow), deliveries: null }));
  }

  const shown = rows.slice(0, INVITATION_PAGE);
  const last = shown[shown.length - 1];
  return { invitations: shown, older: rows.length > INVITATION_PAGE && last ? cursorFor(last) : null };
}

