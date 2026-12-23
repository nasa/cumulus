#!/bin/bash
# Print the fingerprint of the terraform state files for $DEPLOYMENT.
# Exits non-zero (and prints nothing) if either state file can't be read.
set -e

fingerprint=""
for key in "$DEPLOYMENT/data-persistence/terraform.tfstate" "$DEPLOYMENT/cumulus/terraform.tfstate"; do
  etag=$(aws s3api head-object --bucket "$TFSTATE_BUCKET" --key "$key" --query ETag --output text)
  modified=$(aws s3api head-object --bucket "$TFSTATE_BUCKET" --key "$key" --query LastModified --output text)
  fingerprint="${fingerprint}${key}:${etag//\"/}:${modified};"
done

echo "$fingerprint"
