#!/usr/bin/env python3
"""Run the shared importer from any working directory."""
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
from metri.eval_import import main
raise SystemExit(main())
