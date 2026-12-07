/**
 * A CareTeamMember grant is ACTIVE when it is not revoked and not expired
 * (Phase 1: consult grants expire after 30 days). Use this everywhere a
 * grant is checked so an expired grant never opens a patient's data.
 */
export const activeGrant = (now = new Date()) => ({
  revokedAt: null,
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
});

export const isGrantActive = (g: { revokedAt: Date | null; expiresAt?: Date | null } | null | undefined, now = new Date()) =>
  !!g && g.revokedAt === null && (!g.expiresAt || g.expiresAt > now);

export const US_STATES = new Set(
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP".split(" ")
);

/** Empty licensedStates = licence unknown = eligible everywhere; a null patient state cannot be checked = eligible. */
export const isLicensedFor = (licensedStates: string[], patientState: string | null | undefined) =>
  !licensedStates.length || !patientState || licensedStates.includes(patientState.toUpperCase());
