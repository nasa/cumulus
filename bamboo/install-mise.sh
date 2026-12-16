#!/bin/bash

# Install Mise when the CI image does not already provide it, then make the
# tools declared by this checkout available to the calling shell.
if ! command -v mise >/dev/null 2>&1; then
  curl --fail --silent --show-error https://mise.run | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

MISE_REPOSITORY_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mise trust "$MISE_REPOSITORY_ROOT/mise.toml"
mise --cd "$MISE_REPOSITORY_ROOT" install
eval "$(mise activate bash)"
