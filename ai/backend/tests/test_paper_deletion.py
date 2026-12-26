import json
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from app import db
from app.config import Settings
from app.main import create_app
from app.schemas import Paper, Run
from app.services.paper_deletion import PENDING
from test_dedup import merge, upload
from test_ideas import generate, setup, supported
from test_pdf_import import make_pdf


def remove(client, paper_id):
    path = '/api/papers/' + str(paper_id)
    assert client.put(path + '/visibility?removed=true').status_code == 200
    preview = client.get(path + '/deletion')
    assert preview.status_code == 200, preview.text
    return path, preview.json()


def confirm(client, path, preview):
    return client.delete(path, params={'confirmation_token': preview['confirmation_token']})


def test_requires_current_removed_entry_and_exact_scope(tmp_path):
    settings = Settings(data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        paper = db.create_paper(settings.db_path, Paper(title='Metadata only'))
        path = f'/api/papers/{paper.id}'
        assert client.get(path + '/deletion').status_code == 409
        assert client.get(f'/api/papers/{uuid4()}/deletion').status_code == 404
        path, preview = remove(client, paper.id)
        assert preview['documents'] == 0
        assert client.delete(path).status_code == 422
        client.put(path + '/visibility?removed=false')
        assert confirm(client, path, preview).status_code == 409
        _, preview = remove(client, paper.id)
        client.patch(path, json={'title': 'Changed after confirmation'})
        assert confirm(client, path, preview).status_code == 409
        assert confirm(client, path, client.get(path + '/deletion').json()).status_code == 200
        assert confirm(client, path, preview).status_code == 404


def test_delete_merged_entry_preserves_other_papers_and_allows_reimport(tmp_path):
    settings = Settings(data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        first, content = upload(client, 'Primary source', title='Main')
        second, _ = upload(client, 'Secondary source')
        other, retained = upload(client, 'Keep this paper')
        merge(client, first['paper_id'], second['paper_id'])
        assert client.put(f"/api/documents/{second['id']}/reading-day").status_code == 200
        directory = tmp_path / 'translations'
        directory.mkdir()
        for key, doc in [('a'*64, second), ('b'*64, other)]:
            (directory / f'{key}.json').write_text(json.dumps({'document_id': doc['id'], 'cache_key': key}))
        path, preview = remove(client, first['paper_id'])
        assert preview['papers'] == preview['documents'] == 2
        assert confirm(client, '/api/papers/' + second['paper_id'], preview).status_code == 409
        assert confirm(client, path, preview).status_code == 200
        for doc in (first, second):
            assert not (tmp_path / doc['storage_path']).exists()
            assert client.get('/api/documents/' + doc['id']).status_code == 404
        assert (tmp_path / other['storage_path']).read_bytes() == retained
        assert [item.stem for item in directory.iterdir()] == ['b'*64]
        with db.transaction(settings.db_path, write=False) as conn:
            assert not conn.execute('PRAGMA foreign_key_check').fetchall()
            assert not conn.execute('SELECT * FROM reading_days').fetchall()
            assert not conn.execute('SELECT * FROM merge_events').fetchall()
        assert not client.post('/api/documents', files={'file': ('new.pdf', content)}).json()['reused']


@pytest.mark.parametrize('remove_primary', [True, False])
def test_delete_detaches_only_affected_idea_sources_and_clears_runs(tmp_path, monkeypatch, remove_primary):
    settings = Settings('https://stub.invalid/v1', 'controlled', 'fixture-key', data_dir=tmp_path)
    setup(settings, monkeypatch)
    with TestClient(create_app(settings)) as client:
        first, one = supported(client, settings)
        second, two = supported(client, settings, make_pdf([[(40,750,'Different text'), (40,710,'Extra proof.')]]))
        run = generate(client, [one, two])
        if (run['document_id'] == first) != remove_primary:
            first, second = second, first
        idea = '/api/ideas/' + run['output']['idea_id']
        saved = client.get(idea).json()
        doc = client.get('/api/documents/' + first).json()['document']
        path, preview = remove(client, doc['paper_id'])
        assert preview['ideas'] == 1 and preview['notes'] > 0
        assert confirm(client, path, preview).status_code == 200
        remaining = client.get(idea).json()
        assert saved['question'] == remaining['question']
        assert {s['document_id'] for s in remaining['sources']} == {second}
        assert client.get('/api/reading-runs/' + run['id']).status_code == 404
        with db.transaction(settings.db_path, write=False) as conn:
            assert not conn.execute('PRAGMA foreign_key_check').fetchall()
            for table in ('notes', 'runs', 'evidence_blocks', 'parse_reports'):
                assert not conn.execute(f'SELECT * FROM {table} WHERE document_id=?', (first,)).fetchall()


def test_active_task_and_file_errors_keep_removed_entry_recoverable(tmp_path, monkeypatch):
    settings = Settings(data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        first, content = upload(client, 'Original')
        second, _ = upload(client, 'Another file')
        merge(client, first['paper_id'], second['paper_id'])
        path, preview = remove(client, first['paper_id'])
        with db.transaction(settings.db_path) as conn:
            db.insert_run(conn, Run(document_id=first['id'], status='pending'), 'reading')
        assert confirm(client, path, preview).status_code == 409
        with db.transaction(settings.db_path) as conn:
            conn.execute("UPDATE runs SET status='failed'")
        rename = Path.rename
        calls = []

        def fail_second(source, target):
            calls.append(source)
            if len(calls) == 2:
                raise PermissionError('busy')
            return rename(source, target)

        monkeypatch.setattr(Path, 'rename', fail_second)
        assert confirm(client, path, preview).status_code == 500
        assert (tmp_path / first['storage_path']).read_bytes() == content
        assert (tmp_path / second['storage_path']).is_file()
        assert client.get(path).json()['removed']
        (tmp_path / first['storage_path']).unlink()
        assert confirm(client, path, preview).status_code == 200


def test_restart_recovers_before_commit_and_finishes_after_commit(tmp_path, monkeypatch):
    settings = Settings(data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        doc, content = upload(client, 'Interrupted deletion')
        path, preview = remove(client, doc['paper_id'])
        original = tmp_path / doc['storage_path']
        pending = original.with_name(original.name + PENDING)
        original.rename(pending)
    with TestClient(create_app(settings)) as client:
        assert original.read_bytes() == content and not pending.exists()
        unlink = Path.unlink

        def locked(file, **kwargs):
            if file == pending:
                raise PermissionError('locked')
            unlink(file, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(Path, 'unlink', locked)
            assert confirm(client, path, preview).json() == {'deleted': True, 'cleanup_pending': True}
        assert pending.exists() and not original.exists()
    with TestClient(create_app(settings)) as client:
        assert not pending.exists() and not original.exists()
        assert client.get(path).status_code == 404
