'use strict';
/**
 * Every NF REST (envoy grpc-json transcoder) path used by the adapter, in one
 * place so the live spike can check them. Paths come from the
 * google.api.http annotations in gobac src/proto/normalgw/hpl/v1/point.proto,
 * hpl/v2/command.proto and automation/v1/program.proto.
 *
 * VERIFIED = seen in use by an existing app/hook or documented in the MCP docs.
 * PROTO    = taken from the proto annotation only; not yet exercised live.
 */
module.exports = {
  // ---- points (normalgw.hpl.v1.PointManager) ----
  /** GetPoints, structured query. VERIFIED (MCP point-api docs). */
  POINT_QUERY: '/api/v1/point/query',
  /** GetPointsById, GET ?layer=&uuids=a&uuids=b&responseFormat=. VERIFIED (rest-api docs). */
  POINTS_BY_ID: '/api/v1/point/points-id',
  /** UpdatePoints (upsert). VERIFIED (emerson, avuity hooks). */
  POINTS_UPDATE: '/api/v1/point/points',
  /** AddPointsData, one point per request. VERIFIED (emerson hook). */
  POINT_DATA: '/api/v1/point/data',
  /** AddData, batched multi-uuid form; NF >= 3.10.5. PROTO. Falls back to POINT_DATA on 404/405/501. */
  POINTS_DATA_BATCH: '/api/v1/points/data',
  /** GetPointErrors, GET ?uuids=. PROTO. */
  POINT_ERRORS: '/api/v1/point/errors',
  /** ObserveDataUpdates, server stream. GET ?uuids=&layer=&version=&wait=true. PROTO. */
  DATA_UPDATES: '/api/v1/point/updates/data',
  /** GetVersions: last data/points/errors stream versions. PROTO. */
  VERSIONS: '/api/v1/point/updates/version',

  // ---- commands (normalgw.hpl.v2.CommandManager) ----
  /** StartCommand (POST {name, duration|expiresAt}) and GetCommands (GET ?pageSize=). VERIFIED (rest-api docs). */
  COMMAND: '/api/v2/command',
  /** GetCommand (GET; id 0 + ?name= looks up by name), ExtendCommand (POST {newExpiration}), CancelCommand (DELETE). PROTO for name lookup. */
  COMMAND_BY_ID: (id) => `/api/v2/command/${encodeURIComponent(String(id))}`,
  /** Write. VERIFIED path; body shape from proto (WriteCommand.point/value/system_priority). */
  COMMAND_WRITE: '/api/v2/command/write',
  /** Clear (relinquish points without ending the command). PROTO; not on older NF. */
  COMMAND_CLEAR: '/api/v2/command/clear',
  /** ObserveRawCommandActions, server stream. GET ?layer=&uuid=&version=&wait=true&commandIds=. PROTO. */
  COMMAND_ACTIONS: '/api/v2/command/updates/actions',

  // ---- app files (normalgw.automation.v1.ApplicationService) ----
  /** ReadFile (GET) / WriteFile (POST {data: base64}) / DeleteFile. PROTO; only used in files mode 'rest'. */
  APP_FILE: (appId, path) => `/api/v1/apps/${encodeURIComponent(appId)}/files/${String(path).replace(/^\/+/, '')}`,
};
