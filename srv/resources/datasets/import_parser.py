"""Check submitted dataset decimals before their original JSON spelling is discarded."""

from collections.abc import Mapping
from typing import IO, Any

from rest_framework.exceptions import ParseError
from rest_framework.parsers import JSONParser
from rest_framework.utils import json

from srv.resources.datasets.numbers import dataset_decimal


# DRF exposes a single parse hook for a request body parser.
# pylint: disable-next=too-few-public-methods
class DatasetSubmissionParser(JSONParser):
    """Inspect numbers in import previews and dataset resource writes.

    The shared resource endpoints also accept other asset types. Remember precision loss during
    decoding but enforce it only after reading the discriminator, regardless of property order.
    """

    def parse(
        self,
        stream: IO[Any],
        media_type: str | None = None,
        parser_context: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Compare original decimals to the shortest spelling of the decoded value.

        Python integers remain exact and the contract separately enforces the safe integer range.
        """
        lossy = False

        def read_decimal(text: str) -> float:
            nonlocal lossy
            try:
                return dataset_decimal(text)
            except ValueError:
                lossy = True
                return float(text)

        try:
            encoding = (parser_context or {}).get("encoding", "utf-8")
            raw = stream.read()
            text = raw.decode(encoding)
            data: dict[str, Any] = json.loads(text, parse_float=read_decimal)
            content = data.get("content") if isinstance(data, dict) else None
            if isinstance(data, dict) and (
                "dataset" in data
                or (isinstance(content, dict) and content.get("kind") == "DATASET")
            ):
                if lossy or (encoding != "utf-8" and text != raw.decode("utf-8")):
                    raise ParseError("Dataset JSON must preserve numbers and UTF-8 text")
        except (ValueError, LookupError) as error:
            raise ParseError("Invalid JSON") from error
        return data
