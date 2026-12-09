"""Prepare the pinned Cohere 2B encoder for DirectML's Reshape implementation.

Use only for non-empty audio: the encoder's tensor dimensions are positive.
The output stays beside the original graph and shares its external weights.
"""
import argparse
from hashlib import file_digest
from pathlib import Path

import onnx


SOURCE_SHA256 = "c10103215289de448e5bcc4d8c0d371826fb36eda7bddaba1756f7c4c9e2e48f"


def prepare(source, output):
    if output.exists() or source.resolve().parent != output.resolve().parent:
        raise ValueError("Output must be a new graph beside the original encoder")
    with source.open("rb") as f:
        if file_digest(f, "sha256").hexdigest() != SOURCE_SHA256:
            raise ValueError("The encoder does not match the pinned Cohere 2B export")
    model = onnx.load(source, load_external_data=False)
    changed = 0
    for node in model.graph.node:
        if node.op_type == "Reshape":
            for attribute in node.attribute:
                if attribute.name == "allowzero" and attribute.i == 1:
                    attribute.i = 0
                    changed += 1
    if changed != 241:
        raise ValueError("Unexpected encoder reshape topology")
    try:
        onnx.save(model, output)
        onnx.checker.check_model(str(output))
    except Exception:
        output.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    prepare(args.source, args.output)
