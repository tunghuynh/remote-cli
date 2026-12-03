from __future__ import annotations


class Refusal(Exception):
    """A request that must not run. `reason` is a short stable code, `message` is for humans."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message


class ConfigError(Exception):
    pass


class PolicyError(Exception):
    pass
