import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { revertBlueprint } from "./blueprints";
import { revertItem } from "./config-items";
import { revertDashboard, revertDashboardMeta } from "./dashboards";
import { revertHacs } from "./hacs";
import { revertHelper } from "./helpers";
import { revertExpose, revertRegistry } from "./registry";
import { api, type ApiNamespace, type Rec } from "./types";

type Reverter = (s: Session, change: Change) => Promise<Rec>;

const REVERTERS: Record<string, Reverter> = {
  automation: (s, c) => revertItem(s, "automation", c),
  script: (s, c) => revertItem(s, "script", c),
  scene: (s, c) => revertItem(s, "scene", c),
  blueprint: revertBlueprint,
  dashboard: revertDashboard,
  "dashboard-meta": revertDashboardMeta,
  helper: revertHelper,
  registry: revertRegistry,
  expose: revertExpose,
  hacs: revertHacs,
};

export async function revertChange(s: Session, id: number): Promise<Rec> {
  const change = await s.journal.get(id);
  if (!change) throw new Error(`No journaled change #${id}.`);
  if (!change.revertible) throw new Error(`Change #${id} (${change.summary}) cannot be reverted.`);
  if (change.action === "revert") throw new Error(`Change #${id} is itself a revert; repeat the original edit instead.`);
  const reverter = REVERTERS[change.kind];
  if (!reverter) throw new Error(`Changes of kind "${change.kind}" cannot be reverted.`);
  const outcome = await reverter(s, change);
  const reverted = await s.journal.record({
    kind: change.kind,
    target: change.target,
    action: "revert",
    before: change.after,
    after: change.before,
    summary: `Reverted #${id}: ${change.summary}`,
    revertible: false,
  });
  return { reverted: id, change: reverted, summary: change.summary, outcome };
}

export const changes: ApiNamespace = {
  summary: "Undo journal of every configuration write made through this API.",
  fns: {
    list: api(
      "list(opts?: { kind?: string, target?: string, limit?: number }): Promise<{ id, at, kind, target, action, summary, revertible }[]>",
      "Recent changes, newest first, without their before/after payloads.",
      async (s: Session, options: { kind?: string; target?: string; limit?: number } = {}) =>
        (await s.journal.list(options ?? {})).map(({ before: _b, after: _a, ...rest }) => rest),
    ),
    get: api(
      "get(id: number): Promise<{ id, ..., before, after }>",
      "One change with its before and after payloads.",
      async (s: Session, id: number) => {
        const change = await s.journal.get(id);
        if (!change) throw new Error(`No journaled change #${id}.`);
        return change;
      },
    ),
    revert: api(
      "revert(id: number): Promise<{ reverted, change, summary }>",
      "Restores the state before a change: created items are removed, removed items re-created with the same id, edits rolled back. The revert is journaled too.",
      (s: Session, id: number) => revertChange(s, Number(id)),
      true,
    ),
  },
};
