#!/bin/bash
set -ex
. ./bamboo/set-bamboo-env-variables.sh

echo "Locking stack for deployment $DEPLOYMENT"
cd example
set +e
# Wait for the stack to be available
node ./scripts/lock-stack.js lock "$GIT_SHA" "$DEPLOYMENT" true
LOCK_EXISTS_STATUS=$?
echo "Locking status $LOCK_EXISTS_STATUS"

COUNTER=0
while [[ $LOCK_EXISTS_STATUS == 100 ]]; do
  if [[ $COUNTER -gt $TIMEOUT_PERIODS ]]; then
    echo "Timed out waiting for stack to become available"
    exit 1
  fi
  echo "Another build is using the ${DEPLOYMENT} stack."
  sleep 30
  ((COUNTER++))
  node ./scripts/lock-stack.js lock "$GIT_SHA" "$DEPLOYMENT" true
  LOCK_EXISTS_STATUS=$?

  done
if [[ $LOCK_EXISTS_STATUS -gt 0 ]]; then
  exit 1
fi

# clearDeployed marker so it can be reset after deployment
node ./scripts/lock-stack.js clearDeployed "$GIT_SHA" "$DEPLOYMENT"|| exit 1


set -e
echo "Running Terraform deployment $DEPLOYMENT"

# bootstrap-tf-deployment.sh changes directory (it ends in example/cumulus-tf),
# so remember where the example directory is for the commands that follow
EXAMPLE_DIR=$(pwd)

. ../bamboo/bootstrap-tf-deployment.sh

# after success compute statefingerprint and call markDeployed
if [[ $USE_TERRAFORM_ZIPS != true ]]; then
  fingerprint=$(bash "$EXAMPLE_DIR/../bamboo/compute-state-fingerprint.sh") \
    && node "$EXAMPLE_DIR/scripts/lock-stack.js" markDeployed "$GIT_SHA" "$DEPLOYMENT" "" "$fingerprint" \
    || echo "WARNING: deployed marker not written due to issue, the next rerun will redeploy"
fi
