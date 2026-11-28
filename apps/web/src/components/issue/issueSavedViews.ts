import type { SavedView } from "../SavedViewsMenu";
import {
  issueListPreferences,
  IssueListPreferencesSchema,
  type IssueListPreferences,
} from "./issueListPreferences";

export function issueViewMatches(
  view: SavedView<typeof IssueListPreferencesSchema.Type>,
  preferences: IssueListPreferences,
): boolean {
  const key = (value: IssueListPreferences) => {
    const normalized = issueListPreferences(value);
    return JSON.stringify({
      ...normalized,
      label: normalized.label?.toSorted(),
      hideProjects: normalized.hideProjects?.map((pair) => JSON.stringify(pair)).toSorted(),
    });
  };
  return key(issueListPreferences(view.preferences)) === key(preferences);
}
