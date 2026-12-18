'use strict';

/**
 * Shared JSDoc typedefs (docs/internals.md, docs/protocol-format.md).
 * This file has no runtime content; import types with
 * `@type {import('../types').PointView}` and similar.
 */

// ---------------------------------------------------------------- runtime

/**
 * Injected clock. The default is lib/clock.js.
 * @typedef {object} Clock
 * @property {() => number} now epoch ms
 * @property {(fn: Function, ms?: number, ...args: any[]) => any} setTimeout
 * @property {(handle: any) => void} clearTimeout
 * @property {(fn: Function, ms?: number, ...args: any[]) => any} setInterval
 * @property {(handle: any) => void} clearInterval
 */

/**
 * Injected logger. Never use console.* in lib/.
 * @typedef {object} Logger
 * @property {(msg: string, fields?: object) => void} debug
 * @property {(msg: string, fields?: object) => void} info
 * @property {(msg: string, fields?: object) => void} warn
 * @property {(msg: string, fields?: object) => void} error
 */

/**
 * Error with a code string (E_TEMPLATE, E_TOPIC, E_SCHEMA, E_DECODE, ...).
 * E_TEMPLATE errors also carry `path`, `expr` and `detail` (the underlying message).
 * @typedef {Error & {code?: string, path?: string, expr?: string, detail?: string}} CodedError
 */

// ---------------------------------------------------------------- templates

/**
 * A compiled template or value (lib/template). Compile once, evaluate often.
 * @typedef {object} Compiled
 * @property {(context: TemplateContext) => Promise<any>} evaluate
 *   renders against a context; may resolve to undefined (= omit)
 * @property {any} source the original template value
 * @property {string} path JSON path inside the definition, for error messages
 * @property {boolean} constant true when the template has no expressions
 * @property {string[]} expressions the raw JSONata sources it contains
 */

/**
 * A definition-level macro (§5.4 `functions:`).
 * @typedef {object} MacroDef
 * @property {string[]} [params] parameter names, bound as `$name` and `name`
 * @property {string} body raw JSONata
 */

/**
 * A function for the global library: a plain JS function, or one with a
 * JSONata signature.
 * @typedef {Function | {implementation: Function, signature?: string}} TemplateFunction
 */

/**
 * Options for compileTemplate / compileValue.
 * @typedef {object} CompileOptions
 * @property {string} [path] JSON path prefix for errors, e.g. `roles.edge.outbound[0].payload`
 * @property {Object<string, MacroDef|string>} [functions] definition macros
 * @property {Object<string, TemplateFunction>} [extraFunctions] JS functions (e.g. from behaviors' `functions()`)
 * @property {boolean} [patch] document-patch mode: `"$delete"` renders to the DELETE sentinel
 */

/**
 * Template evaluation context (§5.3). Every key is bound both as a JSONata
 * variable (`$params`) and as a field of the input document (`params`).
 * @typedef {object} TemplateContext
 * @property {Object<string, any>} [params]
 * @property {{id: string, name?: string, role: 'host'|'edge'}} [integration]
 * @property {{id: string, clientId?: string, provider?: string}} [conn]
 * @property {number} [now] epoch ms
 * @property {{started: number, epoch: number}} [session]
 * @property {Object<string, string>} [t] topic captures (inbound)
 * @property {string} [topic] full topic (inbound)
 * @property {any} [msg] decoded canonical message tree (inbound)
 * @property {object} [props] MQTT 5 properties (inbound)
 * @property {PointView[]} [points] (outbound)
 * @property {{key: string, device?: string, asset?: object}} [group] (outbound)
 * @property {'interval'|'cov'|'heartbeat'|'birth'|'death'|'event'|'write'|'connect'} [trigger]
 * @property {boolean} [partial]
 * @property {any} [event]
 * @property {WriteBinding[]} [writes] (host OutboundWrite)
 */

// ---------------------------------------------------------------- points

/**
 * The object a template sees for each NF point (§7.2).
 * @typedef {object} PointView
 * @property {string} uuid
 * @property {string} name
 * @property {string} layer
 * @property {Object<string, string>} attrs merged attributes; other layers prefixed `layer.`
 * @property {string} [class] from the model layer
 * @property {string[]} [markers] from the model layer
 * @property {string|null} units NF units enum name (e.g. DEGREES_CELSIUS)
 * @property {number|boolean|string|null} value
 * @property {number} ts observed time of value, epoch ms
 * @property {0|1} quality
 * @property {{stale: boolean, fault: boolean, error: (string|null)}} [status]
 * @property {boolean} writable
 * @property {string[]|Object<string,string>} [enum] enumeration labels
 * @property {string} [device] from export.device
 * @property {string} [externalName] from export.name (pinned if `pin`)
 * @property {object} [asset] asset row from the integration mapping, or {}
 * @property {object} [map] point-template row from the integration mapping, or {}
 * @property {boolean} [changed]
 * @property {'cov'|'heartbeat'|'interval'} [trigger]
 * @property {boolean} [historical]
 */

/**
 * One write handed to an OutboundWrite template (§6.3).
 * @typedef {object} WriteBinding
 * @property {PointView} point
 * @property {any} value
 * @property {number} [priority]
 * @property {boolean} [relinquish]
 * @property {{id: string, name?: string, expiresAt?: number}} [command]
 */

/**
 * Upsert shape for nf.points.upsert (internals §6).
 * @typedef {object} PointUpsert
 * @property {string} uuid
 * @property {string} layer
 * @property {string} name
 * @property {string} [parentName]
 * @property {Object<string, string>} [attrs]
 * @property {string} [units]
 * @property {string[]} [enum]
 * @property {boolean} [writable]
 * @property {string} [hplDriver]
 */

// ---------------------------------------------------------------- topics

/**
 * A compiled inbound topic pattern (lib/topic, §5.5).
 * @typedef {object} Pattern
 * @property {string} source the pattern as written
 * @property {string} filter derived MQTT subscription filter
 * @property {string[]} [filters] every subscription filter, when the pattern combines several (combinePatterns)
 * @property {string[]} names capture names in order
 * @property {PatternSegment[]} segments
 * @property {(topic: string) => (Object<string, string>|null)} match
 * @property {(captures: Object<string, string>) => string} format
 *   builds a concrete topic from captures (optional/rest may be omitted)
 */

/**
 * @typedef {object} PatternSegment
 * @property {'literal'|'one'|'enum'|'optional'|'rest'} kind
 * @property {string} [value] literal text
 * @property {string} [name] capture name
 * @property {string[]} [values] allowed values (enum)
 */

/**
 * @typedef {object} TopicOptions
 * @property {boolean} [aws] also enforce AWS IoT Core limits (256 bytes, ≤7 slashes)
 * @property {number} [maxBytes] override the UTF-8 byte limit (default 65535)
 */

// ---------------------------------------------------------------- codecs / connection

/**
 * @typedef {object} Codec
 * @property {(buf: Buffer, opts?: {topic?: string}) => any} decode
 * @property {(tree: any, opts?: {topic?: string}) => Buffer} encode
 * @property {string} contentType
 */

/**
 * @typedef {object} ConnectionStatus
 * @property {'connecting'|'connected'|'reconnecting'|'auth_failed'|'tls_error'|'stopped'} state
 * @property {string} [reason]
 * @property {number} [since]
 * @property {number} [credentialExpiresAt]
 */

/**
 * Protocol registry listing entry (internals §4).
 * @typedef {object} ProtocolListing
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {'bundled'|'local'} source
 * @property {string} path
 * @property {boolean} valid
 * @property {{path: string, message: string}[]} errors
 */

/**
 * Behavior plugin module (internals §7).
 * @typedef {object} BehaviorModule
 * @property {string} name
 * @property {('host'|'edge')[]} roles
 * @property {object} optionsSchema
 * @property {(options: object, api: object) => object} create
 */

module.exports = {};
