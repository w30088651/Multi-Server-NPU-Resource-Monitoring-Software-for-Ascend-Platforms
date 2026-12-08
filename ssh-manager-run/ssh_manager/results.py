"""统一结果对象。"""
from dataclasses import dataclass

from . import errors


@dataclass
class Result:
    rc: int
    stdout: str = ""
    stderr: str = ""
    duration: float = 0.0
    error_type: str = ""

    def __post_init__(self):
        if not self.error_type:
            self.error_type = errors.classify(self.rc, self.stderr,
                                              timed_out=(self.rc == -9))
