"""Shared parsing for task result records, with the latest result taking precedence."""
import math
import re

SCORE = re.compile(r'Task ended (?:with|in) score\s*:\s*(\S+)', re.IGNORECASE)
CODE = re.compile(r'Task successful ended with code\s*:\s*(\S+)', re.IGNORECASE)


def history_score(data):
    turns = data.get('turns', []) if isinstance(data, dict) else []
    if not isinstance(turns, list):
        return None
    for turn in reversed(turns):
        if not isinstance(turn, dict) or turn.get('role') != 'system':
            continue
        content = turn.get('content')
        if not isinstance(content, str):
            continue
        match = SCORE.search(content)
        if match:
            try:
                score = float(match.group(1))
            except ValueError:
                return None
            return score if math.isfinite(score) and 0 <= score <= 1 else None
        match = CODE.search(content)
        if match:
            return 1.0 if match.group(1) == '2' else 0.0
    return None
