"""Run an isolated loopback app: uv run --locked python tests/metadata_smoke_app.py."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import time
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import uvicorn
from fastapi.testclient import TestClient

from app import db
from app.agents import assistant
from app.agents.client import Completion
from app.config import PROJECT_ROOT, Settings
from app.main import create_app
from app.schemas import Paper
from app.services import pdf_metadata
from test_pdf_import import make_pdf
from test_pdf_metadata_ai import AUTHOR, KEYWORDS


def seed(client, settings):
    def upload(title, lines, metadata=None, paper_id=None):
        response = client.post('/api/documents', files={'file': (title, make_pdf(lines, metadata=metadata))},
                               data={'paper_id': str(paper_id)} if paper_id else {})
        assert response.status_code == 200, f'{title}: upload HTTP {response.status_code}'
        return response.json()['document']

    new = upload('new.pdf', [[(40, 735, text)] for text in ('New PDF text', 'Middle page', 'Final page')], {
        'Title': 'Smoke New Paper', 'Author': 'Mina Chen', 'Keywords': 'catalog; evidence',
    })
    paper = db.create_paper(settings.db_path, Paper(title='Smoke Old Paper'))
    old = upload('old.pdf', [[(40, 740, 'Legacy PDF text'), (40, 710, 'Abstract'),
                              (40, 690, 'We compared two'), (40, 674, 'models, with 1.5 times the data.')],
                             [(40, 735, 'Second page proof')]], {
        'Title': 'Embedded Old Title', 'Author': 'Ada Huang', 'Keywords': 'legacy; searchable',
    }, paper.id)
    missing = upload('missing.pdf', [[(40, 735, 'This synthetic file will be removed')]])
    (settings.data_dir / missing['storage_path']).unlink()
    paper = db.create_paper(settings.db_path, Paper(title='Smoke AI Paper'))
    ai = upload('ai.pdf', [[(40, 750, AUTHOR), (40, 184, KEYWORDS)]], paper_id=paper.id)
    alternate = upload('alternate.pdf', [[(40, 750, 'Different attachment')]], paper_id=paper.id)
    paper = db.create_paper(settings.db_path, Paper(title='Smoke Replay'))
    replay = client.post('/api/documents', files={'file': ('reader.pdf', (PROJECT_ROOT / 'fixtures/reader.pdf').read_bytes())},
                         data={'paper_id': str(paper.id)}).json()['document']
    return {'new': new, 'old': old, 'missing': missing, 'ai': ai, 'alternate': alternate, 'replay': replay}


def complete_metadata(_settings, _prompt, user):
    data = json.loads(user)
    assert set(data) == {'fields', 'first_page'} and len(data['first_page']) <= 6000
    assert AUTHOR in data['first_page'] and KEYWORDS in data['first_page']
    time.sleep(1)
    values = {'authors': ([AUTHOR], AUTHOR), 'keywords': (['citations', 'peer review'], KEYWORDS)}
    return Completion(json.dumps({'items': [
        {'field': field, 'values': values[field][0], 'evidence': values[field][1]} for field in data['fields'] if field in values
    ]}), None, 1)


def answer_question(_settings, _prompt, user):
    data = json.loads(user)
    line = data['lines'][-1]
    if line['text'] == 'Second page proof':
        assert line['page'] == 2 and data['lines'][0]['text'] == 'Legacy PDF text'
        answer = '第二页给出了证据。' if not data['history'] else '追问仍指向第二页。'
    else:
        time.sleep(0.7)
        answer = '旧附件的回答'
    return Completion(json.dumps({'answer': answer, 'citations': [line['line']]}), None, 1)


if __name__ == '__main__':
    with TemporaryDirectory(prefix='papertrail-metadata-') as directory:
        settings = Settings('https://stub.invalid/v1', 'isolated-stub', 'fixture-key', data_dir=Path(directory))
        app = create_app(settings)
        with TestClient(app) as client:
            fixtures = seed(client, settings)

        @app.get('/api/_metadata_smoke', include_in_schema=False)
        def smoke_fixtures():
            return fixtures

        with patch.object(pdf_metadata, 'complete', complete_metadata), patch.object(assistant, 'complete', answer_question):
            uvicorn.run(app, host='127.0.0.1', port=18018, access_log=False)
