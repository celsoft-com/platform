// Changes to the instance's record, each applied where it is stored in one step: a writer never
// sends back a whole record it read earlier, so changes made at once never undo one another, and a
// revoked agent stays revoked.

import { changeAgents, type AgentChange } from "./agents.ts";
import type { InstanceRecord, Progress, Trouble } from "./setup.ts";

// Fields given as undefined are removed; progress is merged into setup, and trouble by what was being checked.
export interface FieldsChange {
  kind: "set";
  fields: Partial<InstanceRecord>;
  progress?: Partial<Progress>;
  trouble?: Record<string, Trouble | undefined>;
}

export type Change = FieldsChange | AgentChange;

export function applyChange(record: InstanceRecord | undefined, change: Change): InstanceRecord | undefined {
  if (change.kind !== "set") return record && changeAgents(record, change);
  const next = { ...record, ...change.fields } as InstanceRecord;
  if (change.progress) next.setup = { ...record?.setup, ...change.progress };
  if (change.trouble) next.trouble = Object.fromEntries(Object.entries({ ...record?.trouble, ...change.trouble }).filter(([, t]) => t)) as Record<string, Trouble>;
  for (const [key, value] of Object.entries(change.fields)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
  return next;
}
