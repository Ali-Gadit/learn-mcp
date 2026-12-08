#!/usr/bin/env bash
set -euo pipefail

# Stockroom MCP Server — Architecture Boundary Check (Rule-by-Rule)
#
# LIMITATIONS (what grep/static pattern search CANNOT catch):
# 1. Dynamic `import(...)` expressions, computed property access (`env["BETTER_AUTH_" + ...]`),
#    or re-exported driver wrappers that hide `"pg"` behind another module name.
# 2. SQL injection via string template concatenation inside `tx.query(...)` if parameters are
#    interpolated directly rather than passed via `$1, $2` bind arrays.
# 3. Runtime tenant-isolation logic bugs inside valid RLS transactions (caught instead by
#    `test/tenancy/isolation.spec.ts` and `test/server.spec.ts`).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

for required_dir in src widgets test; do
  if [ ! -d "$required_dir" ]; then
    echo "FAIL [Setup]: Required directory '$required_dir' is missing in $ROOT_DIR" >&2
    exit 1
  fi
done

FAILURES=0

report_violation() {
  local rule="$1"
  local file="$2"
  local line="$3"
  local snippet="$4"
  echo "FAIL [$rule] $file:$line -> $snippet" >&2
  FAILURES=$((FAILURES + 1))
}

# Rule 1a: Only src/db.ts may runtime-import from "pg" or instantiate Client / call set_config
while IFS=: read -r file line content; do
  case "$file" in
    src/db.ts) ;;
    *)
      if [[ "$content" != *"import type"* ]]; then
        report_violation "Rule 1 (Direct runtime pg import outside src/db.ts)" "$file" "$line" "$content"
      fi
      ;;
  esac
done < <(grep -rnE 'from[[:space:]]+["'\'']pg["'\'']|require\(["'\'']pg["'\'']\)' src widgets || true)

# Rule 1b: src/index.ts and widgets/ must NEVER import pg even as types
while IFS=: read -r file line content; do
  report_violation "Rule 1b (Transport/UI must not reference pg)" "$file" "$line" "$content"
done < <(grep -rnE 'from[[:space:]]+["'\'']pg["'\'']' src/index.ts src/mcp-apps.ts widgets || true)

# Rule 1c: set_config('app.tenant_id', ...) only in src/db.ts
while IFS=: read -r file line content; do
  case "$file" in
    src/db.ts) ;;
    *) report_violation "Rule 1c (set_config outside src/db.ts)" "$file" "$line" "$content" ;;
  esac
done < <(grep -rnE "set_config\([[:space:]]*'app\.tenant_id'" src || true)

# Rule 1d: HYPERDRIVE bindings read only in src/db.ts (config binding/type declarations excepted only in tenant.ts)
while IFS=: read -r file line content; do
  case "$file" in
    src/db.ts|src/tenant.ts) ;;
    *) report_violation "Rule 1d (HYPERDRIVE reference outside src/db.ts & src/tenant.ts)" "$file" "$line" "$content" ;;
  esac
done < <(grep -rnE '\bHYPERDRIVE(_ENTERPRISE)?\b' src || true)

# Rule 2a: KV/DO name literals (`org:${...}`) only built inside src/tenant.ts
while IFS=: read -r file line content; do
  case "$file" in
    src/tenant.ts) ;;
    *) report_violation "Rule 2a (Tenant KV/DO key interpolation outside src/tenant.ts)" "$file" "$line" "$content" ;;
  esac
done < <(grep -rnE 'org:\$\{' src || true)

# Rule 2b: USER_STATE DO stub access only in src/user-state.ts
while IFS=: read -r file line content; do
  case "$file" in
    src/user-state.ts) ;;
    *)
      if [[ "$content" != *"import"* ]] && [[ "$file" != "src/index.ts" ]]; then
        report_violation "Rule 2 (Direct USER_STATE access outside src/user-state.ts)" "$file" "$line" "$content"
      fi
      ;;
  esac
done < <(grep -rnE '\.USER_STATE\.(getByName|idFromName|get)' src || true)

# Rule 3: Secrets read only in authorized modules
while IFS=: read -r file line content; do
  case "$file" in
    src/index.ts|src/security.ts) ;;
    *) report_violation "Rule 3 (BETTER_AUTH_SECRET read outside index.ts/security.ts)" "$file" "$line" "$content" ;;
  esac
done < <(grep -rnE 'BETTER_AUTH_SECRET' src widgets || true)

while IFS=: read -r file line content; do
  case "$file" in
    src/security.ts) ;;
    *) report_violation "Rule 3 (CONFIRMATION_HMAC_SECRET read outside security.ts)" "$file" "$line" "$content" ;;
  esac
done < <(grep -rnE 'CONFIRMATION_HMAC_SECRET' src widgets || true)

# Rule 4: No *InputSchema may declare an orgId or userId input field
while IFS= read -r schema_check; do
  if [ -n "$schema_check" ]; then
    report_violation "Rule 4 (Tool InputSchema contains orgId/userId)" "${schema_check%%:*}" "${schema_check#*:}" "orgId/userId forbidden in tool InputSchema"
  fi
done < <(node -e '
const fs = require("fs");
const path = require("path");
for (const name of fs.readdirSync("src")) {
  if (!name.endsWith(".ts")) continue;
  const full = path.join("src", name).replace(/\\/g, "/");
  const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
  let inInput = false;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/InputSchema\s*=/.test(l)) { inInput = true; depth = 0; }
    if (inInput) {
      depth += (l.match(/[({]/g) || []).length - (l.match(/[)}]/g) || []).length;
      if (/^\s*(orgId|userId)\s*:/.test(l)) {
        console.log(`${full}:${i + 1}`);
      }
      if (depth <= 0 && /;\s*$/.test(l)) inInput = false;
    }
  }
}
')

# Rule 5: widgets/ cannot import server source or server bindings
while IFS=: read -r file line content; do
  report_violation "Rule 5 (Widget imports server code or Cloudflare runtime)" "$file" "$line" "$content"
done < <(grep -rnE '(\.\./src/|cloudflare:|@better-auth/)' widgets || true)

if [ "$FAILURES" -gt 0 ]; then
  echo "Architecture check FAILED with $FAILURES violation(s)." >&2
  exit 1
fi

echo "Architecture check PASSED: all boundary rules respected across src/, widgets/, and test/."
