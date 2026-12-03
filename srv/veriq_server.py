"""The Python module entry reuses the single control-service CLI for offline installs and containers.

They run the same configuration validation, migration, and production startup flow via python -m veriq_server, avoiding
a second startup path that lacks safety checks.

This module does not parse a second set of arguments or dynamically supplement release metadata. After importing the
CLI, it invokes the entry only when run as a module; a normal package import does not start the service.
"""

from srv.config.cli import main

if __name__ == "__main__":
    main()
