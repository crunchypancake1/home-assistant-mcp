export const GUIDES: Record<string, string> = {
  createAutomation:
    "1) search spec.entities/spec.services for the real ids and fields. 2) ha.dev.validate({ triggers, conditions, actions }) while drafting. 3) ha.automations.save(config) with triggers/conditions/actions (current schema: trigger:, action:); it validates, journals and writes, and returns { id, entity_id }. 4) ha.automations.trigger(ref) or ha.dev.watchTrigger to test. 5) ha.automations.trace(ref) to confirm the run. Undo with ha.changes.revert(change).",
  debugAutomation:
    "ha.automations.traces(ref) lists runs (state, error, last_step); ha.automations.trace(ref) shows ordered steps with results. No run at all: the trigger never fired, check ha.dev.watchTrigger(trigger, { seconds: 30 }) and the entity's state history. Stopped at a condition: ha.dev.testCondition(condition). Errors: ha.logs.errors({ search: alias }) and ha.logs.raw({ grep }).",
  addIntegration:
    "ha.integrations.search('name') -> check config_flow. ha.integrations.discovered() lists devices already found. ha.integrations.setup(domain) returns the first step { flowId, fields, errors, description, url? }; answer with ha.integrations.step(flowId, { field: value }). A step with a url (OAuth) needs the user to open it, then call step(flowId) again. Menus take { next_step_id }. type 'create_entry' means done; ha.integrations.abort(flowId) cancels. Ask the user for passwords instead of guessing.",
  installFromHacs:
    "ha.hacs.list({ search, category }) -> ha.hacs.add(url, category) if it is not listed -> ha.hacs.download(repo) -> if restartRequired, ha.system.restart() (checks config first) -> ha.integrations.setup(domain) to configure it. ha.changes.revert re-installs the previous version.",
  cleanUpEntities:
    "ha.audit() and ha.registry.orphans() find candidates. ha.registry.update('entity', ref, { disabled_by: 'user' }) or { hidden_by: 'user' } are the gentle options; ha.registry.remove('entity', ref) deletes (not revertible). Rename and re-area with update({ name, area_id, new_entity_id }). Use ha.registry.expose(refs, { expose }) for voice assistants.",
  optimiseAutomations:
    "ha.audit() flags broken, idle, legacy-syntax and missing-entity automations. For each: ha.automations.get(ref), simplify (merge duplicate triggers, replace template conditions with state/numeric_state, use mode: restart/queued for overlapping runs), ha.automations.save(config). Compare with ha.automations.traces afterwards.",
  readLogs:
    "ha.logs.errors({ integration, level, search }) for the in-memory error list with counts; ha.logs.raw({ source: 'core', lines: 300, grep: 'zha' }) for full text; ha.apps.logs(slug) for apps. To investigate an integration: ha.integrations.setLogLevel(domain, 'debug'), reproduce, read ha.logs.raw({ grep: domain }).",
  undo:
    "Every configuration write returns a change id. ha.changes.list() shows recent ones; ha.changes.get(id) shows before/after; ha.changes.revert(id) restores. Not revertible: integration removal, entity removal, restarts, updates, blueprint removal.",
};

export interface WsCommand {
  type: string;
  params: string;
  note: string;
}

export const WS_COMMANDS: WsCommand[] = [
  { type: "search/related", params: "{ item_type, item_id }", note: "Items connected to an area, automation, device, entity, floor, label, scene, script..." },
  { type: "get_triggers_for_target", params: "{ target, expand_group? }", note: "Also get_conditions_for_target and get_services_for_target." },
  { type: "extract_from_target", params: "{ target }", note: "Resolves a target to entity, device and area ids." },
  { type: "manifest/get", params: "{ integration }", note: "Integration manifest." },
  { type: "config_entries/get", params: "{ type_filter?, domain? }", note: "Config entries." },
  { type: "config_entries/update", params: "{ entry_id, title?, pref_disable_new_entities?, pref_disable_polling? }", note: "Rename or set preferences on an entry." },
  { type: "config_entries/subentries/list", params: "{ entry_id }", note: "Also subentries/update and subentries/delete." },
  { type: "config/entity_registry/get_entries", params: "{ entity_ids }", note: "Several registry records at once." },
  { type: "trace/contexts", params: "{ domain?, item_id? }", note: "Trace contexts for logbook correlation." },
  { type: "logger/log_level", params: "{ module, level, persistence }", note: "Per-module log level." },
  { type: "render_template", params: "{ template, variables?, timeout? }", note: "Subscription; use ha.wsCollect." },
  { type: "diagnostics/list", params: "{}", note: "Integrations that provide diagnostics." },
  { type: "backup/details", params: "{ backup_id }", note: "One backup; also backup/config/info." },
  { type: "integration/setup_info", params: "{}", note: "Setup durations per integration." },
  { type: "hacs/info", params: "{}", note: "HACS status. Also hacs/repository/release_notes, hacs/repository/refresh." },
  { type: "lovelace/info", params: "{}", note: "Dashboard mode info." },
];
