import { cliLocale } from "@suduo/client-contracts";
import { readFileSync } from "node:fs";
import { messagesFor } from "../../i18n/messages/index.js";
import type { DatabasePort } from "./database-port.js";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface MigrationResult {
  appliedVersions: number[];
  currentVersion: number;
}

const INITIAL_SCHEMA_URL = new URL(
  "./migrations/001_m1_initial.sql",
  import.meta.url,
);
const APPROVAL_MODES_URL = new URL(
  "./migrations/002_approval_modes.sql",
  import.meta.url,
);
const V2_CLEAN_LOCAL_STATE_URL = new URL(
  "./migrations/010_v2_clean_local_state.sql",
  import.meta.url,
);
const V2_SESSION_OBSERVATION_STATE_URL = new URL(
  "./migrations/011_v2_session_observation_state.sql",
  import.meta.url,
);
const V2_SESSION_OBSERVATION_HEALTH_URL = new URL(
  "./migrations/012_v2_session_observation_health.sql",
  import.meta.url,
);

const SESSION_MODEL_OVERRIDES_URL = new URL(
  "./migrations/013_session_model_overrides.sql",
  import.meta.url,
);

const SESSION_LIST_METADATA_URL = new URL(
  "./migrations/014_session_list_metadata.sql",
  import.meta.url,
);

const SESSION_CONTEXT_TOOLS_URL = new URL(
  "./migrations/015_session_context_tools.sql",
  import.meta.url,
);

const ROOM_TASKS_URL = new URL(
  "./migrations/016_room_tasks.sql",
  import.meta.url,
);

const SESSION_LOCALE_URL = new URL(
  "./migrations/017_session_locale.sql",
  import.meta.url,
);

const WORKSPACE_MAPPING_SCOPE_URL = new URL(
  "./migrations/018_workspace_mapping_scope.sql",
  import.meta.url,
);

const SESSION_AGENT_GRAPH_URL = new URL(
  "./migrations/019_session_agent_graph.sql",
  import.meta.url,
);

const APPROVAL_DECISIONS_URL = new URL(
  "./migrations/020_approval_decisions.sql",
  import.meta.url,
);

const SESSION_READ_ONLY_URL = new URL(
  "./migrations/021_session_read_only.sql",
  import.meta.url,
);

const SESSION_REFERENCES_URL = new URL(
  "./migrations/022_session_references.sql",
  import.meta.url,
);

const DELEGATIONS_URL = new URL(
  "./migrations/023_delegations.sql",
  import.meta.url,
);

const REVIEW_REPORTS_URL = new URL(
  "./migrations/024_review_reports.sql",
  import.meta.url,
);

const TRIALS_URL = new URL(
  "./migrations/025_trials.sql",
  import.meta.url,
);

const SHARED_DRAFTS_URL = new URL(
  "./migrations/026_shared_drafts.sql",
  import.meta.url,
);

const EXTERNAL_TARGETS_URL = new URL(
  "./migrations/028_external_targets.sql",
  import.meta.url,
);

const CAPABILITIES_URL = new URL(
  "./migrations/027_capabilities.sql",
  import.meta.url,
);

const SESSION_TITLE_SOURCE_URL = new URL(
  "./migrations/029_session_title_source.sql",
  import.meta.url,
);

const SESSION_LIST_PINS_URL = new URL(
  "./migrations/030_session_list_pins.sql",
  import.meta.url,
);

const SESSION_LIST_ORDER_URL = new URL(
  "./migrations/031_session_list_order.sql",
  import.meta.url,
);

const SESSION_LIST_MARKS_URL = new URL(
  "./migrations/032_session_list_marks.sql",
  import.meta.url,
);

const PROJECT_MEMORIES_URL = new URL(
  "./migrations/033_project_memories.sql",
  import.meta.url,
);

const PROJECT_KNOWLEDGE_URL = new URL(
  "./migrations/034_project_knowledge.sql",
  import.meta.url,
);

const SESSION_OPENING_URL = new URL(
  "./migrations/035_session_opening.sql",
  import.meta.url,
);

const DELEGATION_ACCEPTANCE_URL = new URL(
  "./migrations/036_delegation_acceptance.sql",
  import.meta.url,
);

const DELEGATION_WORKSPACES_URL = new URL(
  "./migrations/037_delegation_workspaces.sql",
  import.meta.url,
);

const AGENT_PROFILE_UPDATES_URL = new URL(
  "./migrations/038_agent_profile_updates.sql",
  import.meta.url,
);

const ROOM_SESSION_SHARES_URL = new URL(
  "./migrations/039_room_session_shares.sql",
  import.meta.url,
);

const SESSION_READS_URL = new URL(
  "./migrations/040_session_reads.sql",
  import.meta.url,
);

const SESSION_MARK_ACTIVE_URL = new URL(
  "./migrations/041_session_mark_active.sql",
  import.meta.url,
);

const V2_MIGRATION_VERSIONS = new Set([1, 2, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);

export function loadM1Migrations(): Migration[] {
  return [
    {
      version: 1,
      name: "m1_initial",
      sql: readFileSync(INITIAL_SCHEMA_URL, "utf8"),
    },
    {
      version: 2,
      name: "approval_modes",
      sql: readFileSync(APPROVAL_MODES_URL, "utf8"),
    },
    {
      version: 10,
      name: "v2_clean_local_state",
      sql: readFileSync(V2_CLEAN_LOCAL_STATE_URL, "utf8"),
    },
    {
      version: 11,
      name: "v2_session_observation_state",
      sql: readFileSync(V2_SESSION_OBSERVATION_STATE_URL, "utf8"),
    },
    {
      version: 12,
      name: "v2_session_observation_health",
      sql: readFileSync(V2_SESSION_OBSERVATION_HEALTH_URL, "utf8"),
    },
    {
      version: 13,
      name: "session_model_overrides",
      sql: readFileSync(SESSION_MODEL_OVERRIDES_URL, "utf8"),
    },
    {
      version: 14,
      name: "session_list_metadata",
      sql: readFileSync(SESSION_LIST_METADATA_URL, "utf8"),
    },
    {
      version: 15,
      name: "session_context_tools",
      sql: readFileSync(SESSION_CONTEXT_TOOLS_URL, "utf8"),
    },
    {
      version: 16,
      name: "room_tasks",
      sql: readFileSync(ROOM_TASKS_URL, "utf8"),
    },
    {
      version: 17,
      name: "session_locale",
      sql: readFileSync(SESSION_LOCALE_URL, "utf8"),
    },
    {
      version: 18,
      name: "workspace_mapping_scope",
      sql: readFileSync(WORKSPACE_MAPPING_SCOPE_URL, "utf8"),
    },
    {
      version: 19,
      name: "session_agent_graph",
      sql: readFileSync(SESSION_AGENT_GRAPH_URL, "utf8"),
    },
    {
      version: 20,
      name: "approval_decisions",
      sql: readFileSync(APPROVAL_DECISIONS_URL, "utf8"),
    },
    {
      version: 21,
      name: "session_read_only",
      sql: readFileSync(SESSION_READ_ONLY_URL, "utf8"),
    },
    {
      version: 22,
      name: "session_references",
      sql: readFileSync(SESSION_REFERENCES_URL, "utf8"),
    },
    {
      version: 23,
      name: "delegations",
      sql: readFileSync(DELEGATIONS_URL, "utf8"),
    },
    {
      version: 24,
      name: "review_reports",
      sql: readFileSync(REVIEW_REPORTS_URL, "utf8"),
    },
    {
      version: 25,
      name: "trials",
      sql: readFileSync(TRIALS_URL, "utf8"),
    },
    {
      version: 26,
      name: "shared_drafts",
      sql: readFileSync(SHARED_DRAFTS_URL, "utf8"),
    },
    {
      version: 27,
      name: "capabilities",
      sql: readFileSync(CAPABILITIES_URL, "utf8"),
    },
    {
      version: 28,
      name: "external_targets",
      sql: readFileSync(EXTERNAL_TARGETS_URL, "utf8"),
    },
    {
      version: 29,
      name: "session_title_source",
      sql: readFileSync(SESSION_TITLE_SOURCE_URL, "utf8"),
    },
    {
      version: 30,
      name: "session_list_pins",
      sql: readFileSync(SESSION_LIST_PINS_URL, "utf8"),
    },
    {
      version: 31,
      name: "session_list_order",
      sql: readFileSync(SESSION_LIST_ORDER_URL, "utf8"),
    },
    {
      version: 32,
      name: "session_list_marks",
      sql: readFileSync(SESSION_LIST_MARKS_URL, "utf8"),
    },
    {
      version: 33,
      name: "project_memories",
      sql: readFileSync(PROJECT_MEMORIES_URL, "utf8"),
    },
    {
      version: 34,
      name: "project_knowledge",
      sql: readFileSync(PROJECT_KNOWLEDGE_URL, "utf8"),
    },
    {
      version: 35,
      name: "session_opening",
      sql: readFileSync(SESSION_OPENING_URL, "utf8"),
    },
    {
      version: 36,
      name: "delegation_acceptance",
      sql: readFileSync(DELEGATION_ACCEPTANCE_URL, "utf8"),
    },
    {
      version: 37,
      name: "delegation_workspaces",
      sql: readFileSync(DELEGATION_WORKSPACES_URL, "utf8"),
    },
    {
      version: 38,
      name: "agent_profile_updates",
      sql: readFileSync(AGENT_PROFILE_UPDATES_URL, "utf8"),
    },
    {
      version: 39,
      name: "room_session_shares",
      sql: readFileSync(ROOM_SESSION_SHARES_URL, "utf8"),
    },
    {
      version: 40,
      name: "session_reads",
      sql: readFileSync(SESSION_READS_URL, "utf8"),
    },
    {
      version: 41,
      name: "session_mark_active",
      sql: readFileSync(SESSION_MARK_ACTIVE_URL, "utf8"),
    },
  ];
}

export function runMigrations(
  database: DatabasePort,
  migrations: readonly Migration[] = loadM1Migrations(),
  now: () => number = Date.now,
): MigrationResult {
  configureDatabase(database);
  ensureMigrationTable(database);

  const applied = new Set(
    database
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all<{ version: number }>()
      .map((row) => row.version),
  );
  const legacyVersions = [...applied].filter(
    (version) => !V2_MIGRATION_VERSIONS.has(version),
  );
  if (legacyVersions.length > 0) {
    // 只在启动时打开本机数据库会遇到（自检用的是新建的临时库），报错按系统语言（中英双语 S8）。
    throw new Error(messagesFor(cliLocale(process.env)).cli.legacyMigrations(legacyVersions));
  }
  const appliedVersions: number[] = [];

  for (const migration of [...migrations].sort(
    (left, right) => left.version - right.version,
  )) {
    if (applied.has(migration.version)) {
      continue;
    }

    database.transaction(() => {
      database.exec(stripPragmas(migration.sql));
      database
        .prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (@version, @name, @appliedAt)",
        )
        .run({
          version: migration.version,
          name: migration.name,
          appliedAt: now(),
        });
    })();
    appliedVersions.push(migration.version);
  }

  const row = database
    .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get<{ version: number }>();

  return {
    appliedVersions,
    currentVersion: row?.version ?? 0,
  };
}

function configureDatabase(database: DatabasePort): void {
  database.exec(
    [
      "PRAGMA foreign_keys = ON;",
      "PRAGMA journal_mode = WAL;",
      "PRAGMA synchronous = NORMAL;",
      "PRAGMA busy_timeout = 5000;",
    ].join("\n"),
  );
}

function ensureMigrationTable(database: DatabasePort): void {
  database.exec(
    [
      "CREATE TABLE IF NOT EXISTS schema_migrations (",
      "  version INTEGER PRIMARY KEY,",
      "  name TEXT NOT NULL UNIQUE,",
      "  applied_at INTEGER NOT NULL",
      ") STRICT;",
    ].join("\n"),
  );
}

function stripPragmas(sql: string): string {
  return sql.replace(/^\s*PRAGMA\s+[^;]+;\s*$/gimu, "");
}
