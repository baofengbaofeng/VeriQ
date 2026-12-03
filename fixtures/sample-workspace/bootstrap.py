"""The repository entry point only delegates to the installed VeriQ example import module; the algorithm.

Resources have a single authoritative source inside the Python package, and no second HTTP, validation, or publishing
implementation that could diverge from the installed release is maintained.

Prefer the control service's existing Python environment; an installed release can run the same-named module directly.
This entry point does not inject repository source into sys.path and does not implicitly fall back to arbitrary file
paths.
"""

from srv.examples.bootstrap import entrypoint


if __name__ == "__main__":
    entrypoint()
