"""Write a half-precision-safe RMS normalization variant of the pilot encoder.

This targets the pinned Whisperian 2B ONNX export used by cohere-asr-pilot.py.
Keep the new graph beside the original so both use the same external weights.
"""

import argparse
from collections import defaultdict
from hashlib import file_digest
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
import onnx
from onnx import helper, numpy_helper


SOURCE_SHA256 = "c10103215289de448e5bcc4d8c0d371826fb36eda7bddaba1756f7c4c9e2e48f"


def rewrite(source, target):
    with source.open("rb") as graph_file:
        if file_digest(graph_file, "sha256").hexdigest() != SOURCE_SHA256:
            raise ValueError("The input graph does not match the pinned 2B encoder")
    model = onnx.load(source, load_external_data=False)
    graph = model.graph
    uses = defaultdict(list)
    for node in graph.node:
        for value in node.input:
            uses[value].append(node)

    def sole_consumer(node, op_type):
        consumers = uses[node.output[0]]
        if len(consumers) != 1 or consumers[0].op_type != op_type:
            raise ValueError(f"Unexpected normalization topology at {node.name}")
        return consumers[0]

    constants = {item.name: item for item in graph.initializer}
    additions = {}
    replaced = set()
    floor = "pilot_rms_floor"
    if floor in constants:
        raise ValueError("Input graph already has pilot normalization")
    graph.initializer.append(numpy_helper.from_array(np.array(2**-14, dtype=np.float32), floor))
    for square in (node for node in graph.node if node.op_type == "Pow"):
        if float(numpy_helper.to_array(constants[square.input[1]])) != 2:
            raise ValueError(f"Unexpected exponent at {square.name}")
        mean = sole_consumer(square, "ReduceMean")
        sqrt = sole_consumer(mean, "Sqrt")
        inverse = sole_consumer(sqrt, "Reciprocal")
        result = sole_consumer(inverse, "Mul")
        residual = square.input[0]
        axis = mean.input[1]
        if residual not in result.input or numpy_helper.to_array(constants[axis]).tolist() != [-1]:
            raise ValueError(f"Unexpected normalization operands at {square.name}")

        # Scale before squaring to keep large encoder activations in range.
        # The scale cancels out of RMS normalization for nonzero vectors.
        prefix = square.name + "_pilot_"
        ops = [
            ("Abs", [residual], "abs"),
            ("ReduceMax", [prefix + "abs", axis], "max"),
            ("Max", [prefix + "max", floor], "scale"),
            ("Div", [residual, prefix + "scale"], "scaled"),
            ("Mul", [prefix + "scaled", prefix + "scaled"], "square"),
            ("ReduceMean", [prefix + "square", axis], "mean"),
            ("Sqrt", [prefix + "mean"], "sqrt"),
            ("Max", [prefix + "sqrt", floor], "denominator"),
        ]
        additions[square.name] = [helper.make_node(op, inputs, [prefix + output], name=prefix + output)
                                  for op, inputs, output in ops]
        additions[square.name].append(helper.make_node(
            "Div", [prefix + "scaled", prefix + "denominator"], list(result.output), name=result.name))
        replaced.update(node.name for node in (square, mean, sqrt, inverse, result))

    if len(additions) != 289:
        raise ValueError(f"Expected 289 normalization sites, found {len(additions)}")
    nodes = []
    for node in graph.node:
        if node.name in additions:
            nodes.extend(additions[node.name])
        elif node.name not in replaced:
            nodes.append(node)
    del graph.node[:]
    graph.node.extend(nodes)
    # Keep the staging file beside the external weights so the checker can
    # resolve their relative paths before the output becomes available.
    with NamedTemporaryFile(dir=target.parent, suffix=".onnx", delete=False) as staged_file:
        staged = Path(staged_file.name)
    try:
        onnx.save(model, staged)
        onnx.checker.check_model(str(staged))
        staged.rename(target)
    finally:
        staged.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.output.exists() or args.source.resolve().parent != args.output.resolve().parent:
        parser.error("Output must be a new graph beside the input graph")
    rewrite(args.source, args.output)


if __name__ == "__main__":
    main()
