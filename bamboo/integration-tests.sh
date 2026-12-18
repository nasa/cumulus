#!/bin/bash
set -ex
. ./bamboo/use-working-directory.sh
. ./bamboo/set-bamboo-env-variables.sh
. ./bamboo/abort-if-not-pr-or-redeployment.sh
. ./bamboo/abort-if-skip-integration-tests.sh

if [[ $USE_CACHED_BOOTSTRAP == true ]]; then ## Change into cached cumulus dir
  echo "*** Using cached bootstrap build dir"
  cd /cumulus/
fi

### confirmLock will fail if the stack is already locked with a different SHA,
### *redeploy* if no lock, and continue if a lock is in place already with a matching
### SHA
set +e
node ./example/scripts/lock-stack.js confirmLock "$GIT_SHA" "$DEPLOYMENT"
CHECK_STATUS=$?
set -e
if [[ $CHECK_STATUS -eq 101 ]]; then
  if [[ $USE_TERRAFORM_ZIPS == true ]]; then
    ./bamboo/deploy-dev-integration-test-stack.sh
    ./bamboo/bootstrap-integration-tests.sh
  else
  # compute fingerprint, fall back to empty if no stack exists with the key
  fingerprint=$(./bamboo/compute-state-fingerprint.sh) || fingerprint=""
  if node ./example/scripts/lock-stack.js checkDeployed "$GIT_SHA" "$DEPLOYMENT" "$STACK_LOCK_OWNER" "$fingerprint"; then
    echo "*** Stack already deployed for this build, skipping redeploy"
  else
    echo "*** Stack is unlocked, reprovisioning"
    ./bamboo/deploy-dev-integration-test-stack.sh
    ./bamboo/bootstrap-integration-tests.sh
  fi
fi

if [[ $CHECK_STATUS -eq 1 ]]; then
  echo "*** Stack is locked by another build *or* another error occurred in lock-stack.js"
  exit 1
fi

if [[ $LOCK_EXISTS_STATUS -gt 0 ]]; then
  exit 1
fi

cd example && npm run int-test
