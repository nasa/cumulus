#!/bin/bash

set +e

echo Running parallel integration tests

# print a dot to output every minute for CI
(while true; do sleep 60; echo .; done) &
DOT_PID="$!"

# list of slower specs that need to be triggered early
SLOW=(
    spec/parallel/testAPI/sqsRuleSpec.js
    spec/parallel/cnmWorkflow/KinesisTestTriggerSpec.js
    spec/parallel/createReconciliationReport/CreateReconciliationReportSpec.js
    spec/parallel/cnmWorkflow/KinesisTestTriggerWithUniqueGranuleIdsSpec.js
    spec/parallel/startSF/startSfSpec.js
    spec/parallel/replays/KinesisReplaySpec.js
)
ALL=$(find spec/parallel -type f \( -name '*spec.js' -or -name '*Spec.js' \) | sort)
# Get all tests except for the slow ones
REST=$(printf '%s\n' "$ALL" | grep -vxFf <(printf '%s\n' "${SLOW[@]}"))
# First pipe in the slow one, then the rest to create the
# desired order with slow tests first
TESTS="$(printf '%s\n' "${SLOW[@]}") $REST"
echo "Integration tests are ordered to run slowest specs first to reduce overall run time"
echo $TESTS

testOutputDir=scripts/test_output
testTimeout=1200

rm -r -f $testOutputDir
mkdir -p $testOutputDir

echo "" | ../node_modules/.bin/parallel -j "${INTEGRATION_CONCURRENCY:=0}" sh scripts/run_test.sh  $testOutputDir $testTimeout ::: $TESTS
result=$?
echo parallel tests complete: $result suite failures

# print test output to console
find "$testOutputDir" -mindepth 1 -maxdepth 1 -name '*-passed.txt' -exec cat {} \;
echo "********* FAILED TESTS ***************"
find "$testOutputDir" -mindepth 1 -maxdepth 1 -name '*-failed.txt' -exec cat {} \;
echo '**************************************'

rm -rf $testOutputDir

kill "$DOT_PID"
exit $result
