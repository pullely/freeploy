// The slug sent with a new team (layout/TeamSwitcher.tsx). membership-worker takes a-z, 0-9 and hyphens, 2 to 63
// characters, and slugs are unique, so a short random end lets two teams share a name.
/** A slug for a new team: its name, lower-cased, with a short random end so two teams can share a name. */
export function teamSlug(name: string, random: string = crypto.randomUUID().slice(0, 6)): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/, "");
  return base ? `${base}-${random}` : `team-${random}`;
}
