"""Run with backend/.venv/Scripts/python.exe scripts/test-api.py from the app root."""
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from app.agents.client import ModelError, complete
from app.config import Settings


def main() -> int:
    started = time.monotonic()
    result = {'status': 'failed'}
    try:
        reply = complete(Settings.from_env(), 'Return only a JSON object.', 'Reply exactly with {"ok":true}.')
        result.update(api_calls=reply.calls, usage=reply.usage)
        if json.loads(reply.content) != {'ok': True}:
            raise ValueError('响应未满足测试要求')
        result['status'] = 'passed'
    except ModelError as exc:
        result.update(error=str(exc), api_calls=exc.calls)
    except (ValueError, TypeError):
        result['error'] = '模型输出不是预期的 JSON：{"ok":true}'
    result['elapsed_ms'] = round((time.monotonic() - started) * 1000)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
