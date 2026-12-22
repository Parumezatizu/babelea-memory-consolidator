#!/usr/bin/env bash
set -euo pipefail

resolve_node() {
  # 1. Explicit override
  if [[ -n "${BABELEA_NODE_BIN:-}" && -x "${BABELEA_NODE_BIN}" ]]; then
    printf '%s\n' "${BABELEA_NODE_BIN}"
    return 0
  fi

  # 2. Latest nvm Node 24
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [[ -d "${nvm_dir}/versions/node" ]]; then
    local candidate
    candidate="$(
      find "${nvm_dir}/versions/node" -maxdepth 3 -type f -path '*/v24.*/bin/node' -executable 2>/dev/null \
        | sort -V -r \
        | head -n 1 || true
    )"
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  fi

  # 3. System node (major >= 22)
  local sys_node
  if sys_node="$(command -v node 2>/dev/null)"; then
    local major
    major="$("${sys_node}" -p "parseInt(process.versions.node.split('.')[0], 10)" 2>/dev/null || echo 0)"
    if [[ "${major}" -ge 22 ]]; then
      printf '%s\n' "${sys_node}"
      return 0
    fi
  fi

  return 1
}

NODE_BIN="$(resolve_node)" || {
  echo "run-node24.sh: Node.js >= 22 (preferring v24) not found. Set BABELEA_NODE_BIN." >&2
  exit 1
}

exec "${NODE_BIN}" "$@"
