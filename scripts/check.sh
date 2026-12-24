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

if (cd "$ROOT/extension" && node -e 'require("@playwright/test").chromium.launch().then((b) => b.close(), () => process.exit(1))'); then
  echo "==> TypeScript: the extension's pages in a browser"
  (cd "$ROOT/extension" && FW_SIM_TEST_PYTHON="$(command -v "$PYTHON")" npx playwright test)
elif [ -n "${CI:-}" ]; then
  echo "==> no browser: CI tests the pages in one (cd extension && npx playwright install --with-deps --only-shell chromium)" >&2
  exit 1
else
  echo "==> no browser: the pages are not tested (cd extension && npx playwright install --only-shell chromium, 300 MB)"
fi

echo "==> Python: unit tests"
(cd "$ROOT" && "$PYTHON" -m unittest discover -s tests -p 'test_*.py')

if [ -n "$RUFF" ]; then
  echo "==> Python: ruff lint & format check"
  (cd "$ROOT" && "$RUFF" check world tests && "$RUFF" format --check world tests)
elif [ -n "${CI:-}" ]; then
  echo "==> Python: ruff not installed: CI checks with it (pip install -e '.[dev]')" >&2
  exit 1
else
  echo "==> Python: ruff not installed (skipping; install via pip install -e '.[dev]')"
fi

PYRIGHT="${PYRIGHT:-}"
if [ -z "$PYRIGHT" ]; then
  if [ -x "$ROOT/.venv/bin/pyright" ]; then
    PYRIGHT="$ROOT/.venv/bin/pyright"
  elif command -v pyright >/dev/null 2>&1; then
    PYRIGHT="$(command -v pyright)"
  fi
fi

if [ -n "$PYRIGHT" ]; then
  echo "==> Python: pyright typecheck"
  (cd "$ROOT" && "$PYRIGHT" -p pyproject.toml --pythonpath "$PYTHON")
elif [ -n "${CI:-}" ]; then
  echo "==> Python: pyright not installed: CI checks with it (pip install -e '.[dev]')" >&2
  exit 1
else
  echo "==> Python: pyright not installed (skipping)"
fi

echo "==> All checks passed!"
