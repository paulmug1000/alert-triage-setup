/**
 * ============================================================================
 * AUTO-GENERATED SUPABASE DATABASE ROW TYPES GENERATOR
 * ============================================================================
 * Derives `types/database.gen.d.ts` deterministically from `supabase/migrations/*.sql`
 * via `scripts/lib/supabaseSchemaParser.mjs` (zero network access, zero runtime cost).
 *
 * Usage:
 *   npm run gen:types
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";
import { parseSupabaseMigrationsSchema } from "./lib/supabaseSchemaParser.mjs";

export function tableNameToPascalRow(tableName) {
  const pascal = String(tableName || "")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("");
  return `${pascal}Row`;
}

export function sqlTypeToTsType(sqlType = "TEXT", nullable = true) {
  const raw = String(sqlType || "TEXT").trim().toLowerCase();
  const isArray = /\[\s*\]$/.test(raw) || /\barray\b/.test(raw);
  const base = raw.replace(/\[\s*\]/g, "").replace(/\([^)]*\)/g, "").trim();

  let tsType = "any";
  if (isArray) {
    if (/\b(?:int|integer|smallint|bigint|numeric|decimal|real|float|double|serial|bigserial)\b/.test(base)) {
      tsType = "number[]";
    } else if (/\bbool(?:ean)?\b/.test(base)) {
      tsType = "boolean[]";
    } else if (/\bjsonb?\b/.test(base)) {
      tsType = "any[]";
    } else {
      tsType = "string[]";
    }
  } else if (/\bjsonb?\b/.test(base)) {
    // Polymorphic JSONB columns (arrays or objects) stay `any`; refine per-service via domain types.
    return "any";
  } else if (/\b(?:uuid|text|varchar|character varying|char|citext|date|time|timestamptz|timestamp|inet)\b/.test(base)) {
    tsType = "string";
  } else if (/\b(?:int|integer|smallint|bigint|serial|bigserial|numeric|decimal|real|float|double)\b/.test(base)) {
    tsType = "number";
  } else if (/\bbool(?:ean)?\b/.test(base)) {
    tsType = "boolean";
  } else {
    return "any";
  }

  return nullable ? `${tsType} | null` : tsType;
}

export function buildDatabaseDtsContent(schema) {
  const tableNames = [...schema.tables.keys()].sort((a, b) => a.localeCompare(b));
  const lines = [
    "// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.",
    "// Regenerate with: npm run gen:types",
    "// Source: supabase/migrations/*.sql via scripts/lib/supabaseSchemaParser.mjs",
    "",
  ];

  const mappingLines = [];
  for (const tableName of tableNames) {
    const ifaceName = tableNameToPascalRow(tableName);
    const cols = [...(schema.tables.get(tableName) || [])].sort((a, b) => a.localeCompare(b));
    const typesMap = schema.columnTypes?.get(tableName) || new Map();

    lines.push(`export interface ${ifaceName} {`);
    for (const col of cols) {
      const meta = typesMap.get(col) || { sqlType: "TEXT", nullable: true };
      const propKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(col) ? col : JSON.stringify(col);
      lines.push(`  ${propKey}: ${sqlTypeToTsType(meta.sqlType, meta.nullable)};`);
    }
    lines.push("}");
    lines.push("");
    mappingLines.push(`  ${JSON.stringify(tableName)}: ${ifaceName};`);
  }

  lines.push("export interface DatabaseTables {");
  lines.push(...mappingLines);
  lines.push("}");
  lines.push("");
  lines.push("export type TableName = keyof DatabaseTables;");
  lines.push("export type TableRow<T extends TableName> = DatabaseTables[T];");
  lines.push("");

  return lines.join("\n");
}

function resolveAppRoot() {
  if (fs.existsSync(path.join(process.cwd(), "supabase", "migrations"))) return process.cwd();
  const sub = path.join(process.cwd(), "pulse-management-system");
  if (fs.existsSync(path.join(sub, "supabase", "migrations"))) return sub;
  throw new Error("Run from pulse-management-system or pulse-ecosystem root.");
}

const isDirectCli = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).endsWith("generate-supabase-types.mjs")
);

if (isDirectCli) {
  const appRoot = resolveAppRoot();
  const schema = parseSupabaseMigrationsSchema(path.join(appRoot, "supabase", "migrations"));
  const outPath = path.join(appRoot, "types", "database.gen.d.ts");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const content = buildDatabaseDtsContent(schema);
  fs.writeFileSync(outPath, content, "utf8");
  console.log(`Generated ${path.relative(appRoot, outPath).replace(/\\/g, "/")} (${schema.tables.size} tables from ${schema.migrationCount} migrations).`);
}
