import { MARKET_DATA_SCHEMA_VERSION } from "./market-data.js";

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function diagnostic(code, message, severity = "error", details) {
  return details === undefined
    ? { code, message, severity }
    : { code, message, severity, details };
}

function errorDetails(error) {
  return { error: String(error?.message || error) };
}

export function getInputRecords(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.records) ? value.records : [];
}

// Cache and history share the observation envelope. Only the cache predates
// envelope versioning and can migrate an object with no valid version.
export function decodeObservationStore(raw, name, version, normalize) {
  const diagnostics = [];
  const result = envelope => ({
    ok: !diagnostics.some(item => item.severity === "error"),
    envelope,
    [name]: envelope,
    diagnostics,
    needsMigration: envelope !== null && diagnostics.length > 0,
  });
  const fail = (code, message, details) => {
    diagnostics.push(diagnostic(code, message, "error", details));
    return result(null);
  };
  if (raw == null || (typeof raw === "string" && !raw.trim())) {
    return result({ schemaVersion: version, records: [] });
  }
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return fail("invalid-json", `Market ${name} contains invalid JSON.`, errorDetails(error));
    }
  }

  const cache = name === "cache";
  let records;
  if (Array.isArray(parsed)) {
    diagnostics.push(diagnostic("legacy-array-envelope", `Legacy market ${name} array.`, "warning"));
    records = parsed;
  } else {
    if (!isObject(parsed) || !Array.isArray(parsed.records)) {
      return fail(cache && isObject(parsed) ? "invalid-records" : "invalid-envelope",
        `Market ${name} requires a records array.`);
    }
    const schemaVersion = Number(parsed.schemaVersion);
    if (cache && (!Number.isInteger(schemaVersion) || schemaVersion <= 0)) {
      diagnostics.push(diagnostic("missing-schema-version", "Missing cache schema version.", "warning"));
    } else if (schemaVersion !== version) {
      return fail("unsupported-schema-version", `Unsupported market ${name} schema: ${parsed.schemaVersion}.`, {
        schemaVersion: cache ? schemaVersion : parsed.schemaVersion,
        supportedSchemaVersion: version,
      });
    }
    records = parsed.records;
  }

  const normalized = normalize(records);
  const { invalidCount, unsupportedSchemaCount, migratedSchemaCount, duplicateCount } = normalized;
  if (invalidCount) diagnostics.push(diagnostic("invalid-records-dropped",
    `Invalid market ${name} records: ${invalidCount}.`, "error", { count: invalidCount }));
  if (unsupportedSchemaCount) diagnostics.push(diagnostic("unsupported-record-schema",
    `Unsupported record schemas: ${unsupportedSchemaCount}.`, "error",
    { count: unsupportedSchemaCount, supportedSchemaVersion: MARKET_DATA_SCHEMA_VERSION }));
  if (migratedSchemaCount) diagnostics.push(diagnostic("record-schema-normalized",
    `Normalized legacy records: ${migratedSchemaCount}.`, "warning", { count: migratedSchemaCount }));
  if (duplicateCount) diagnostics.push(diagnostic(cache ? "duplicate-records-collapsed" : "duplicate-samples-collapsed",
    `Duplicate market ${name} records: ${duplicateCount}.`, "warning", { count: duplicateCount }));
  return result({ schemaVersion: version, records: normalized.records });
}

export function resolveGMGetValue(explicit) {
  if (typeof explicit === "function") return explicit;
  return typeof GM_getValue === "function" ? GM_getValue : null;
}

export function resolveGMSetValue(explicit) {
  if (typeof explicit === "function") return explicit;
  return typeof GM_setValue === "function" ? GM_setValue : null;
}

export function loadObservationStore(name, storageKey, options, decode) {
  const getValue = resolveGMGetValue(options.getValue);
  let raw, error;
  if (getValue) {
    try {
      raw = getValue(storageKey, null);
    } catch (cause) {
      error = diagnostic("gm-read-failed", `Failed to read market ${name}.`, "error", errorDetails(cause));
    }
  } else {
    error = diagnostic("gm-get-unavailable", "GM_getValue is not available.");
  }
  if (!error) return { ...decode(raw, options), raw, storageKey };
  return { ok: false, envelope: null, [name]: null, storageKey, diagnostics: [error], needsMigration: false,
    ...(name === "cache" && { raw }) };
}

export function saveObservationStore(name, storageKey, setValue, envelope, diagnostics = []) {
  if (!setValue) {
    return { ok: false, envelope: null, [name]: null, storageKey,
      diagnostics: [diagnostic("gm-set-unavailable", "GM_setValue is not available.")],
      ...(name === "cache" && { raw: undefined }) };
  }
  const raw = JSON.stringify(envelope);
  try {
    setValue(storageKey, raw);
    return { ok: true, envelope, [name]: envelope, storageKey, raw, diagnostics };
  } catch (error) {
    return { ok: false, envelope, [name]: envelope, storageKey, raw,
      diagnostics: [diagnostic("gm-write-failed", `Failed to write market ${name}.`, "error", errorDetails(error))] };
  }
}
