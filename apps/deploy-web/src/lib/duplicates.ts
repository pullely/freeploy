// DP-309: the environment page's notice of the never-started duplicates that the New Resource page created before
// DP-296 (deploy-core's GET/POST …/projects/{uuid}/environments/{env_uuid}/duplicates).

/** A never-started duplicate, with the resource it duplicates (deploy-core's DuplicateCandidate). */
export interface DuplicateCandidate {
  kind: "service" | "database";
  uuid: string;
  name: string;
  template: string;
  createdAt: string;
  duplicateOf: { uuid: string; name: string; started: boolean };
}

export interface DuplicatesData {
  candidates: DuplicateCandidate[];
  windowSeconds: number;
  canDelete: boolean;
}

/** The deploy-core path of an environment's duplicates, below its environment path. */
export const duplicatesPath = (environmentApi: string): string => `${environmentApi}/duplicates`;

/** The notice's title: "N unused duplicate resources were created by an earlier bug". */
export function duplicatesTitle(n: number): string {
  return n === 1 ? "1 unused duplicate resource was created by an earlier bug" : `${n} unused duplicate resources were created by an earlier bug`;
}

/** One line of the list, and of the dialog: what is removed and what stays. */
export function duplicateLine(c: DuplicateCandidate): string {
  const kind = c.kind === "service" ? "Service" : "Database";
  return `${kind} "${c.name}" (${c.template}), never started — a copy of "${c.duplicateOf.name}", which stays.`;
}
