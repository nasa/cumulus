#!/bin/bash
set -ex

SECONDS=0

. ./bamboo/use-working-directory.sh
. ./bamboo/set-bamboo-env-variables.sh
. ./bamboo/abort-if-not-pr-or-redeployment.sh
. ./bamboo/abort-if-skip-integration-tests.sh
echo "Setup time finished in $SECONDS"

if [[ $USE_TERRAFORM_ZIPS == true ]]; then
  ## If this flag is set, we want to use the output of the 'publish' stage
  ## to deploy in the integration test stage, so abort
  exit 0;
fi

if [[ $USE_CACHED_BOOTSTRAP == true ]]; then
  ## Change into cached cumulus, pull down /cumulus ref and run there
  echo "*** Using cached bootstrap"
  cd /cumulus/
  git fetch --all
  git checkout "$GIT_SHA"
fi

. ./bamboo/install-mise.sh

echo "***Deploying stack with built source"
echo "***Preparing to deploy stack with built source at $SECONDS seconds"

# Extract cache of compiled TS files
./bamboo/extract-ts-build-cache.sh

npm install
npm run ci:bootstrap-no-scripts
npx lerna run prepublish
npm run package
echo "Completed deploy prep steps at $SECONDS, deploying integration test stack"

. ./bamboo/deploy-integration-stack.sh
echo "Completed deploy of the integration test stack at $SECONDS"
