import Foundation
import HappyStore
import HappyWire

/// Settings › Agents (app/(app)/settings/agents.tsx): the computers, then
/// each configurable agent's default permission, model and effort.
public enum AgentsPage {
    /// One computer under Machines.
    public struct MachineRow: Equatable, Sendable {
        public var id: String
        public var name: String
        /// `platform • online`, without the platform when it is unknown.
        public var subtitle: String
        public var online: Bool
        /// The machine a tap opens: a reachable daemon first, else the one
        /// the computer is named after.
        public var targetMachineId: String?
    }

    /// Computers online first, then the most recently active.
    public static func machineRows(_ machines: [MachineRecord], online: String, offline: String) -> [MachineRow] {
        machineRows(sorted: sortedChoices(machines), online: online, offline: offline)
    }

    private static func machineRows(sorted: [MachineChoice], online: String, offline: String) -> [MachineRow] {
        sorted.map { choice in
            let machine = choice.happyMachine ?? choice.rigMachine
            let platform = machine?.metadata?["platform"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let status = choice.online ? online : offline
            let subtitle = [platform, status].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " • ")
            let target = [choice.happyMachine, choice.rigMachine].compactMap { $0 }.first(where: \.active) ?? machine
            return MachineRow(id: choice.id, name: choice.name, subtitle: subtitle, online: choice.online, targetMachineId: target?.id)
        }
    }

    /// The CLI the code defaults are described for: the first listed
    /// computer's Happy CLI, which is where a new session most likely starts.
    public static func defaultsCLIVersion(_ machines: [MachineRecord]) -> String? {
        defaultsCLIVersion(sorted: sortedChoices(machines))
    }

    private static func defaultsCLIVersion(sorted: [MachineChoice]) -> String? {
        sorted.first(where: { $0.happyMachine != nil })?
            .happyMachine?.metadata?["happyCliVersion"]?.stringValue
    }

    static func sortedChoices(_ machines: [MachineRecord]) -> [MachineChoice] {
        // Array.sort isn't stable; the index keeps ties in collect order.
        // Online choices keep a deterministic name/id order between heartbeats;
        // offline choices stay most-recent first. Matches happy-app's
        // sortAgentSettingsMachineChoices.
        MachineChoice.collect(machines).enumerated().sorted { left, right in
            if left.element.online != right.element.online { return left.element.online }
            if !left.element.online, !right.element.online, left.element.activeAt != right.element.activeAt {
                return left.element.activeAt > right.element.activeAt
            }
            if left.element.name != right.element.name { return left.element.name < right.element.name }
            if left.element.id != right.element.id { return left.element.id < right.element.id }
            return left.offset < right.offset
        }.map(\.element)
    }

    /// Daemons refresh model catalogs every ~5 minutes; keep a recent one usable for up to 30.
    static let catalogFreshnessMs: Int64 = 30 * 60 * 1000

    public struct CatalogSource: Equatable, Sendable {
        public var machineId: String
        public var machineName: String
        public var metadata: JSONValue
        public var online: Bool
        public var detectedAt: Int64?
        public var fresh: Bool
    }

    static func hasAgentCatalog(_ metadata: JSONValue?, _ agent: AgentDefaults.Agent) -> Bool {
        guard let metadata else { return false }
        switch agent {
        case .codex:
            return !(metadata["codexModels"]?["options"]?.arrayValue ?? []).isEmpty
        case .claude:
            return metadata["claudeModels"] != nil && metadata["claudeModels"] != .null
        case .agy:
            return !(metadata["agyModels"]?["options"]?.arrayValue ?? []).isEmpty
        case .gemini, .openclaw:
            return false
        }
    }

    static func catalogDetectedAt(_ metadata: JSONValue, _ agent: AgentDefaults.Agent) -> Int64? {
        let value: JSONValue?
        switch agent {
        case .codex: value = metadata["codexModels"]?["detectedAt"]
        case .claude: value = metadata["claudeModels"]?["detectedAt"]
        case .agy: value = metadata["agyModels"]?["detectedAt"]
        case .gemini, .openclaw: value = nil
        }
        guard let number = value?.numberValue else { return nil }
        return Int64(number)
    }

    /// The machines this account actually uses for an agent, most recently
    /// used first. Mirrors happy-app's `preferredAgentMachineIds`: Settings
    /// has no target machine, so follow the latest non-archived session for
    /// the agent rather than letting a rarely used machine's older catalog
    /// win because its name sorts first or its daemon probed last.
    static func preferredMachineIds(
        _ sessions: [SessionRecord]?,
        agent: AgentDefaults.Agent
    ) -> [String] {
        guard let sessions else { return [] }
        var latest: [String: Int64] = [:]
        for session in sessions {
            guard let metadata = session.metadata,
                  let machineId = metadata["machineId"]?.stringValue, !machineId.isEmpty else { continue }
            if metadata["isSideChat"]?.boolValue == true
                || metadata["lifecycleState"]?.stringValue == "archived" { continue }
            let rawFlavor = metadata["flavor"]?.stringValue
            let flavor = rawFlavor?.isEmpty == true ? nil : rawFlavor
            let matches = agent == .claude ? flavor == nil || flavor == "claude" : flavor == agent.rawValue
            guard matches else { continue }
            let at = max(session.updatedAt, session.createdAt)
            if at > (latest[machineId] ?? Int64.min) { latest[machineId] = at }
        }
        return latest.sorted { left, right in
            if left.value != right.value { return left.value > right.value }
            return left.key < right.key
        }.map(\.key)
    }

    /// Preferred source when Settings has no target machine: online catalogs
    /// first (an offline stale catalog never overrides an online one), follow
    /// the machine most recently used for this agent when it has a catalog,
    /// otherwise fresh before stale, then the deterministic online order.
    static func selectCatalogSource(
        _ machines: [MachineRecord],
        agent: AgentDefaults.Agent,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        preferredMachineIds: [String] = []
    ) -> CatalogSource? {
        var candidates: [(choice: MachineChoice, source: CatalogSource)] = []
        for choice in sortedChoices(machines) {
            guard let machine = choice.happyMachine, let metadata = machine.metadata,
                  hasAgentCatalog(metadata, agent) else { continue }
            let detectedAt = catalogDetectedAt(metadata, agent)
            candidates.append((choice, CatalogSource(
                machineId: machine.id,
                machineName: choice.name,
                metadata: metadata,
                online: choice.online,
                detectedAt: detectedAt,
                fresh: detectedAt.map { now - $0 <= catalogFreshnessMs } ?? false
            )))
        }
        let online = candidates.filter { $0.source.online }
        let pool = online.isEmpty ? candidates : online
        for machineId in preferredMachineIds {
            if let preferred = pool.first(where: { $0.choice.machineIds.contains(machineId) }) {
                return preferred.source
            }
        }
        return (pool.first(where: { $0.source.fresh }) ?? pool.first)?.source
    }

    /// One field row of an agent's group and the choices it opens.
    public struct FieldRow: Equatable, Sendable {
        public var field: AgentDefaults.Field
        public var title: String
        /// The Ionicons name.
        public var icon: String
        /// The override's name, or `Default (code default)`.
        public var detail: String
        public var options: [AgentDefaults.Option]
        /// "Use code default"'s subtitle.
        public var codeDefaultName: String
        public var hasOverride: Bool
        public var overrideValue: String?
        /// Codex's free-form model: an override that is not in `options`.
        public var customModel: String?
        public var offersCustomModel: Bool
    }

    /// The fields an agent shows: permission always, model and effort when
    /// the agent has any.
    public static func fields(
        _ agent: AgentDefaults.Agent,
        overrides: [String: JSONValue],
        cliVersion: String?,
        machineMetadata: JSONValue? = nil
    ) -> [FieldRow] {
        let code = AgentDefaults.codeDefaults(agent, cliVersion: cliVersion)
        let effective = AgentDefaults.resolve(overrides, agent, cliVersion: cliVersion)
        let modelOptions = ModelModeOptions.resolveModelCatalog(
            flavor: agent.rawValue,
            machineMetadata: machineMetadata,
            sessionMetadata: nil,
            configuredModelKey: effective.modelMode,
            includeSession: false
        ).models.filter { $0.key != "default" }.map {
            AgentDefaults.Option($0.key, $0.name, $0.description)
        }
        let effortOptions = ModelModeOptions.effortLevelsForModel(
            flavor: agent.rawValue,
            modelKey: effective.modelMode,
            machineMetadata: machineMetadata
        ).map {
            AgentDefaults.Option($0.key, $0.name, $0.description)
        }
        let configs: [(AgentDefaults.Field, String, String, [AgentDefaults.Option])] = [
            (.permissionMode, "Permission", "shield-checkmark-outline", AgentDefaults.permissionModes(agent)),  // agents.tsx:253 "Permission", spelled out
            (.modelMode, "Model", "hardware-chip-outline", modelOptions),  // agents.tsx:260 "Model", spelled out
            (.effortLevel, "Effort", "speedometer-outline", effortOptions),  // agents.tsx:267 "Effort", spelled out
        ]
        return configs.compactMap { field, title, icon, options in
            if field != .permissionMode && options.isEmpty { return nil }
            let overrideValue = AgentDefaults.override(overrides, agent, field)
            let hasOverride = overrideValue != nil
            let detail = hasOverride
                ? AgentDefaults.optionName(options, overrideValue)
                : "Default (\(AgentDefaults.optionName(options, effective[field])))"  // agents.tsx:133 "Default (", spelled out
            let offersCustom = agent == .codex && field == .modelMode
            let isCustom = offersCustom && overrideValue?.isEmpty == false && !options.contains { $0.key == overrideValue }
            return FieldRow(
                field: field,
                title: title,
                icon: icon,
                detail: detail,
                options: options,
                codeDefaultName: AgentDefaults.optionName(options, code[field]),
                hasOverride: hasOverride,
                overrideValue: overrideValue,
                customModel: isCustom ? overrideValue : nil,
                offersCustomModel: offersCustom
            )
        }
    }
}

// MARK: Off the main thread

extension AgentsPage {
    /// The field showing its choices; one at a time across the page.
    public struct OpenField: Equatable, Sendable {
        public var agent: AgentDefaults.Agent
        public var field: AgentDefaults.Field

        public init(_ agent: AgentDefaults.Agent, _ field: AgentDefaults.Field) {
            self.agent = agent
            self.field = field
        }
    }

    /// What the page is worked out from: the account's settings and
    /// machines feeds, and what the reader did on the page.
    public struct Input: Sendable {
        public var settings: SettingsSnapshot?
        public var machines: MachinesSnapshot?
        /// Recent sessions decide which machine's catalog Settings follows.
        public var sessions: [SessionRecord]?
        /// Overrides chosen here, shown until the settings feed speaks again
        /// (agents.tsx writes them to its local settings at once).
        public var chosen: [String: JSONValue]?
        public var open: OpenField?
        /// The screen's language, fixed when it is built: the computers'
        /// subtitles say `status.online` and `status.offline` in it.
        public var language: String

        public init(language: String) {
            self.language = language
        }

        /// The overrides the page shows, and a choice edits.
        public var overrides: [String: JSONValue] {
            chosen ?? settings.map { AccountSettings($0).agentDefaultOverrides } ?? [:]
        }
    }

    /// One agent's group: its fields and, when it is this agent's, the one
    /// showing its choices.
    public struct AgentGroup: Equatable, Sendable {
        public var agent: AgentDefaults.Agent
        public var fields: [FieldRow]
        public var open: AgentDefaults.Field?
    }

    /// A group of the page.
    public enum Group: Hashable, Sendable {
        case machines
        case defaults
        case agent(AgentDefaults.Agent)
    }

    /// agents.tsx reduced to what it draws.
    public struct Content: Equatable, Sendable {
        public var machines: [MachineRow]
        /// "Clear all overrides" is enabled.
        public var hasOverrides: Bool
        public var agents: [AgentGroup]

        public init(
            overrides: [String: JSONValue],
            machines: [MachineRecord],
            open: OpenField?,
            online: String,
            offline: String,
            now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
            sessions: [SessionRecord]? = nil
        ) {
            let sorted = AgentsPage.sortedChoices(machines)
            let cliVersion = AgentsPage.defaultsCLIVersion(sorted: sorted)
            self.machines = AgentsPage.machineRows(sorted: sorted, online: online, offline: offline)
            self.hasOverrides = !overrides.isEmpty
            self.agents = AgentDefaults.Agent.configurable.map { agent in
                let preferred = AgentsPage.preferredMachineIds(sessions, agent: agent)
                let catalog = AgentsPage.selectCatalogSource(
                    machines,
                    agent: agent,
                    now: now,
                    preferredMachineIds: preferred
                )
                AgentGroup(
                    agent: agent,
                    fields: AgentsPage.fields(agent, overrides: overrides, cliVersion: cliVersion, machineMetadata: catalog?.metadata),
                    open: open?.agent == agent ? open?.field : nil
                )
            }
        }

        /// The groups in the order they show.
        public var groups: [Group] {
            [.machines, .defaults] + agents.map { .agent($0.agent) }
        }
    }

    /// The computers' rows that differ from the ones on screen, by id, for
    /// a group that keeps its other rows.
    public struct MachineRowChanges: Equatable, Sendable {
        /// Computers new to the list, to build.
        public var inserted: [MachineRow] = []
        /// Computers on screen whose row now shows something else.
        public var updated: [MachineRow] = []
        /// Computers gone from the list.
        public var removed: [String] = []
        /// Every computer's id in order, when the order or the membership
        /// changed; nil when every row keeps its place.
        public var order: [String]?

        /// The rows built or changed.
        public var count: Int { inserted.count + updated.count }

        /// The changes from `old` to `new`, or nil when the group has to be
        /// built again: it goes between "no machines" and a list, or an id
        /// shows twice (which `MachineChoice.collect` never makes).
        static func between(_ old: [MachineRow], _ new: [MachineRow]) -> MachineRowChanges? {
            guard old.isEmpty == new.isEmpty else { return nil }
            let oldById = Dictionary(old.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let newIds = Set(new.map(\.id))
            guard oldById.count == old.count, newIds.count == new.count else { return nil }
            var changes = MachineRowChanges()
            for row in new {
                if let shown = oldById[row.id] {
                    if shown != row { changes.updated.append(row) }
                } else {
                    changes.inserted.append(row)
                }
            }
            changes.removed = old.map(\.id).filter { !newIds.contains($0) }
            if !old.map(\.id).elementsEqual(new.map(\.id)) {
                changes.order = new.map(\.id)
            }
            return changes
        }
    }

    public struct Update: Sendable {
        public var content: Content
        /// The groups to build (again); the rest stay as they are on screen.
        public var rebuilt: Set<Group>
        /// The computers' rows to patch in place, when the computers group
        /// changed but isn't in `rebuilt`.
        public var machineRows: MachineRowChanges?
    }

    /// The page for `input` and the groups that differ from `applied`, the
    /// page on screen. Nothing until both feeds have spoken, so the page
    /// never shows "no machines" for machines it hasn't read yet, and nothing
    /// when what it draws is unchanged: a heartbeat that leaves the
    /// computers' order and status alone derives nothing.
    public static func derive(_ input: Input, applied: Content?) -> (output: Update, state: Content)? {
        guard input.settings != nil, let machines = input.machines else { return nil }
        let words = TranslationCatalog.catalog(for: input.language)
        let content = Content(
            overrides: input.overrides,
            machines: machines.machines,
            open: input.open,
            online: words("status.online"),
            offline: words("status.offline"),
            sessions: input.sessions
        )
        guard content != applied else { return nil }
        return (update(from: applied, to: content), content)
    }

    static func update(from old: Content?, to new: Content) -> Update {
        guard let old else { return Update(content: new, rebuilt: Set(new.groups)) }
        var update = Update(content: new, rebuilt: [])
        if old.machines != new.machines {
            if let rows = MachineRowChanges.between(old.machines, new.machines) {
                update.machineRows = rows
            } else {
                update.rebuilt.insert(.machines)
            }
        }
        if old.hasOverrides != new.hasOverrides { update.rebuilt.insert(.defaults) }
        for group in new.agents where !old.agents.contains(group) {
            update.rebuilt.insert(.agent(group.agent))
        }
        return update
    }
}
