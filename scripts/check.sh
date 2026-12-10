#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${PYTHON:-}"
if [ -z "$PYTHON" ]; then
  if [ -x "$ROOT/.venv/bin/python" ]; then
    PYTHON="$ROOT/.venv/bin/python"
  else
    PYTHON="python3"
  fi
fi

RUFF="${RUFF:-}"
if [ -z "$RUFF" ]; then
  if [ -x "$ROOT/.venv/bin/ruff" ]; then
    RUFF="$ROOT/.venv/bin/ruff"
  elif command -v ruff >/dev/null 2>&1; then
    RUFF="$(command -v ruff)"
  fi
fi

echo "==> TypeScript: typecheck, lint, format, unit tests (the mock end-to-end test runs the world with \$PYTHON)"
(cd "$ROOT/extension" && FW_SIM_TEST_PYTHON="$(command -v "$PYTHON")" npm run check)

echo "==> Python: unit tests"
(cd "$ROOT" && "$PYTHON" -m unittest discover -s tests -p 'test_*.py')

if [ -n "$RUFF" ]; then
  echo "==> Python: ruff lint & format check"
  (cd "$ROOT" && "$RUFF" check world tests && "$RUFF" format --check world tests)
else
  echo "==> Python: ruff not installed (skipping; install via pip install ruff)"
fi

if command -v pyright >/dev/null 2>&1; then
  echo "==> Python: pyright typecheck"
  (cd "$ROOT" && pyright -p pyproject.toml --pythonpath "$PYTHON")
else
  echo "==> Python: pyright not installed (skipping)"
fi

echo "==> All checks passed!"
