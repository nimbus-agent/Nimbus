import type { Database } from "bun:sqlite";

import { dbRun } from "../db/write.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";

export type UserMcpConnectorRow = {
  service_id: string;
  command: string;
  args_json: string;
  created_at: number;
  read_paths_json: string;
  net_hosts_json: string;
  model_access: number;
  /** JSON array of the canonical directories the server may write beneath (V98); `'[]'` is none. */
  write_paths_json: string;
};

export const USER_MCP_SERVICE_ID_PATTERN = /^mcp_[a-z0-9_]{1,62}$/;

/**
 * True when a dispatcher tool key belongs to a user-registered MCP server. The mesh files a user
 * server under its service id (which {@link USER_MCP_SERVICE_ID_PATTERN} pins to `mcp_...`), and
 * MCPClient prefixes every tool with `<server>_`, so such a key always starts with `mcp_`; no
 * first-party connector service id does. A server id may itself contain `_`, so a key cannot be
 * split back into server and tool — a caller that needs the owning server compares against the
 * canonical key for an action type ({@link userMcpToolKeyForActionType}).
 */
export function isUserMcpToolKey(key: string): boolean {
  return key.startsWith("mcp_");
}

/**
 * The ONE tool key a user-MCP action type may dispatch: `<serviceId>.<tool>` -> `<serviceId>_<tool>`,
 * exactly the pair `connector.userMcpCall` builds. `undefined` when the action type is not a
 * user-MCP type or names no tool.
 */
export function userMcpToolKeyForActionType(actionType: string): string | undefined {
  const dot = actionType.indexOf(".");
  if (dot <= 0 || dot === actionType.length - 1) return undefined;
  const serviceId = actionType.slice(0, dot);
  if (!USER_MCP_SERVICE_ID_PATTERN.test(serviceId)) return undefined;
  return `${serviceId}_${actionType.slice(dot + 1)}`;
}

/**
 * The tool half of a user-MCP action type (after the first `.`): the same alphabet and length the
 * engine allows a model-facing user-MCP tool name (`engine/user-mcp-agent-tools.ts`
 * MODEL_TOOL_NAME_PATTERN / USER_MCP_TOOL_NAME_MAX). Anything else names no tool the owner could
 * have meant and is rendered nowhere: it is UNKNOWN, refused.
 */
const USER_MCP_TOOL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** True when the part of `actionType` after its first `.` is a tool name the door accepts. */
export function userMcpToolSegmentOk(actionType: string): boolean {
  return USER_MCP_TOOL_SEGMENT_PATTERN.test(actionType.slice(actionType.indexOf(".") + 1));
}

/**
 * The server and the tool a user-MCP action type names, or `undefined` when it names none the door
 * can mean: the one place the service pattern, the canonical key and the tool segment are checked
 * together. An approval is for this PAIR; a server id that is a prefix of another, or a tool whose
 * name continues a longer server id, can never make one pair stand for another because the type is
 * split at its first `.` and neither half may contain one.
 */
export function userMcpActionParts(
  actionType: string,
): { readonly serviceId: string; readonly tool: string } | undefined {
  if (userMcpToolKeyForActionType(actionType) === undefined) return undefined;
  if (!userMcpToolSegmentOk(actionType)) return undefined;
  const dot = actionType.indexOf(".");
  return { serviceId: actionType.slice(0, dot), tool: actionType.slice(dot + 1) };
}

export function normalizeUserMcpServiceId(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  if (!USER_MCP_SERVICE_ID_PATTERN.test(s)) {
    return null;
  }
  return s;
}

export function parseUserMcpCommandLine(line: string): { command: string; args: string[] } {
  const trimmed = line.trim();
  if (trimmed === "") {
    throw new Error("MCP command line is empty");
  }
  const parts = trimmed.split(/\s+/).filter((p) => p.length > 0);
  const command = parts[0];
  if (command === undefined || command === "") {
    throw new Error("MCP command line is empty");
  }
  return { command, args: parts.slice(1) };
}

export function validateUserMcpArgsJson(args: string[]): string {
  return JSON.stringify(args);
}

const SELECT_V98 =
  "SELECT service_id, command, args_json, created_at, read_paths_json, net_hosts_json, model_access, write_paths_json FROM user_mcp_connector";
const SELECT_V65 =
  "SELECT service_id, command, args_json, created_at, read_paths_json, net_hosts_json, model_access, '[]' AS write_paths_json FROM user_mcp_connector";
const SELECT_PRE_V65 =
  "SELECT service_id, command, args_json, created_at, '[]' AS read_paths_json, '[]' AS net_hosts_json, 0 AS model_access, '[]' AS write_paths_json FROM user_mcp_connector";

/** Below V98 the column does not exist and no server was ever granted a write directory. */
function selectUserMcp(db: Database): string {
  const version = readIndexedUserVersion(db);
  if (version >= 98) return SELECT_V98;
  return version >= 65 ? SELECT_V65 : SELECT_PRE_V65;
}

export function listUserMcpConnectors(db: Database): UserMcpConnectorRow[] {
  if (readIndexedUserVersion(db) < 11) {
    return [];
  }
  return db.query(`${selectUserMcp(db)} ORDER BY service_id`).all() as UserMcpConnectorRow[];
}

/**
 * The service ids registered with `--model` (`model_access = 1`), sorted — the ONLY servers whose
 * tools may be offered to the model. Below V65 the column does not exist and no server was ever
 * granted model access, so the answer is empty rather than every row.
 */
export function listModelAccessibleUserMcpIds(db: Database): string[] {
  if (readIndexedUserVersion(db) < 65) {
    return [];
  }
  const rows = db
    .query("SELECT service_id FROM user_mcp_connector WHERE model_access = 1 ORDER BY service_id")
    .all() as Array<{ service_id: string }>;
  return rows.map((r) => r.service_id);
}

export function getUserMcpConnector(db: Database, serviceId: string): UserMcpConnectorRow | null {
  if (readIndexedUserVersion(db) < 11) {
    return null;
  }
  return db
    .query(`${selectUserMcp(db)} WHERE service_id = ?`)
    .get(serviceId) as UserMcpConnectorRow | null;
}

export function insertUserMcpConnector(
  db: Database,
  row: Omit<UserMcpConnectorRow, "created_at" | "write_paths_json"> & {
    created_at?: number;
    write_paths_json?: string;
  },
): void {
  const version = readIndexedUserVersion(db);
  if (version < 11) {
    throw new Error("user_mcp_connector requires schema v11+");
  }
  if (version < 65) {
    throw new Error("user_mcp_connector grants require schema v65+");
  }
  const created = row.created_at ?? Date.now();
  const writePaths = row.write_paths_json ?? "[]";
  if (version < 98) {
    // A write grant is never dropped silently: an older schema cannot hold one, so it is refused.
    if (writePaths !== "[]") {
      throw new Error("user_mcp_connector write directories require schema v98+");
    }
    dbRun(
      db,
      `INSERT INTO user_mcp_connector (service_id, command, args_json, created_at, read_paths_json, net_hosts_json, model_access) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        row.service_id,
        row.command,
        row.args_json,
        created,
        row.read_paths_json,
        row.net_hosts_json,
        row.model_access,
      ],
    );
    return;
  }
  dbRun(
    db,
    `INSERT INTO user_mcp_connector (service_id, command, args_json, created_at, read_paths_json, net_hosts_json, model_access, write_paths_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.service_id,
      row.command,
      row.args_json,
      created,
      row.read_paths_json,
      row.net_hosts_json,
      row.model_access,
      writePaths,
    ],
  );
}

export function deleteUserMcpConnector(db: Database, serviceId: string): boolean {
  if (readIndexedUserVersion(db) < 11) {
    return false;
  }
  const r = dbRun(db, `DELETE FROM user_mcp_connector WHERE service_id = ?`, [serviceId]);
  return r.changes > 0;
}
