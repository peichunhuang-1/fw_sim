"""The backends' contract (backend_contract.py) on those that are installed here."""

import importlib.util
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import backend_contract


def load_tests(_loader, _standard, _pattern):
    suite = unittest.TestSuite()
    for name in ("mock", *(["mujoco"] if importlib.util.find_spec("mujoco") else [])):
        for case in backend_contract.cases(name):
            suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(case))
    return suite


if __name__ == "__main__":
    unittest.main()
