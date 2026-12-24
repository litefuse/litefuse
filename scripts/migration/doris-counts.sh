#!/usr/bin/env bash
# Write a deterministic TSV manifest for a quiescent split-table database.
set -euo pipefail
export LC_ALL=C
if [[ $# != 2 || ! -r "$1" || ! "$2" =~ ^[[:alnum:]_]+$ ]]; then
  echo "Usage: bash doris-counts.sh /path/to/client.cnf database" >&2
  exit 2
fi
client=(mysql "--defaults-file=$1" "--database=$2" --batch --skip-column-names)
query() {
  "${client[@]}" --execute="SET time_zone = '+00:00'; $1"
}
tables=$(query 'SHOW TABLES' | sort)
if ! grep -qx scores <<< "$tables"; then
  echo "Missing scores table. Check database and schema version." >&2
  exit 1
fi
while IFS= read -r table; do
  if [[ ! "$table" =~ ^[[:alnum:]_]+$ ]]; then
    echo "Unexpected identifier. Review the table inventory manually." >&2
    exit 1
  fi
  printf 'table\t%s\n' "$table"
  case "$table" in
    spans_*|traces_scalar_*) column=start_time ;;
    scores) column=timestamp ;;
    dataset_run_items_rmt) column=created_at ;;
    *) continue ;;
  esac
  # Include physical rows and their project IDs. Empty tables remain visible
  # via the inventory line. Sort outside Doris to avoid collation differences.
  query "SELECT '$table', project_id, DATE(\`$column\`), COUNT(*),
                MIN(\`$column\`), MAX(\`$column\`)
           FROM \`$table\` GROUP BY project_id, DATE(\`$column\`)" | sort
done <<< "$tables"
