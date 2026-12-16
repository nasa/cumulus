# /// script
# requires-python = ">=3.12.0
# dependencies = [
#   "boto3"
# ]
# ///

import json
import logging
import os
from collections.abc import Callable
from datetime import datetime
from typing import TypedDict

import boto3

logger = logging.getLogger()
logger.setLevel(os.getenv("LOG_LEVEL", "INFO"))


class HandlerReturn(TypedDict):
    statusCode: int
    message: str


class TagObject(TypedDict):
    Key: str
    Value: str


class InstanceObject(TypedDict):
    InstanceId: str
    Tags: list[TagObject]


class InstancesSubObject(TypedDict):
    Instances: list[InstanceObject]


class DescribeResponse(TypedDict):
    Reservations: list[InstancesSubObject]


def should_be_cleaned_up(
    instance_object: InstanceObject,
    today_func: Callable[[], datetime] = datetime.today,
) -> bool:
    """Identify if an instance is expired.

    Expects ec2 instances to have a Tag which specifies its expiration date
    in '%Y-%m-%d' format. will accept further data after a space without issue
    By default this Tag is expected at the Key "Rotate By",
    but can be configured with the environment variable "timeout_key"

    Args:
        instance_object (InstanceTypeDef): has Tags and InstanceId fields
        today_func (Callable): returns current date

    Returns:
        (bool) should this instance be cleaned up

    """
    timeout_key = os.getenv("timeout_key", "Rotate By")
    for tag in instance_object["Tags"]:
        if tag["Key"] == timeout_key:
            rotate_date = datetime.strptime(tag["Value"].split(" ")[0], "%Y-%m-%d")
            if rotate_date < today_func():
                return True
            return False
    logger.warning(f"""never found timeout key for {instance_object["InstanceId"]}""")
    return False


def get_instances_to_clean(
    describe_func,
    today_func: Callable[[], datetime] = datetime.today,
) -> list[str]:
    """Identify instances that should be cleaned.

    Args:
        describe_func (Callable): returns ec2 instance data to be examined
        today_func (Callable): returns current date

    Returns:
        (List[str]): list of expired ec2 instance IDs

    """
    response = describe_func()
    instances = [
        instance
        for reservation in response["Reservations"]
        for instance in reservation["Instances"]
    ]
    return [
        instance["InstanceId"]
        for instance in instances
        if should_be_cleaned_up(instance, today_func)
    ]


def handler(_, __) -> HandlerReturn:
    """Lambda handler.

    Identify ec2 instances that need cleanup and terminate them

    Returns:
        Dict containing status message

    """
    try:
        client = boto3.client("ec2")
        to_clean = get_instances_to_clean(client.describe_instances)
        logger.info(f"attempting to clean up: {to_clean}")
        if to_clean:
            termination = client.terminate_instances(
                InstanceIds=to_clean,
            )
            message = f"termination completed with response {json.dumps(termination)}"
            logger.info(message)
            return {
                "statusCode": 200,
                "message": message,
            }
        message = "execution complete, no expired ec2 instances found"
        logger.info(message)
        return {
            "statusCode": 200,
            "message": message,
        }

    except Exception as e:
        logger.error(f"Error processing order: {str(e)}")
        raise


if __name__ == "__main__":
    handler({}, {})
