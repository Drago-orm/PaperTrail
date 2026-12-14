from datetime import date, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient

from app import db
from app.api import library
from app.config import Settings
from app.main import create_app
from app.schemas import Paper
from test_dedup import merge, upload
from test_pdf_import import make_pdf


def activity(client):
    response = client.get('/api/reading-activity')
    assert response.status_code == 200
    return response.json()


def record(client, doc):
    response = client.put(f"/api/documents/{doc['id']}/reading-day")
    assert response.status_code == 200
    return response.json()['date']


def test_upgrade_does_not_guess_reading_dates(tmp_path, monkeypatch):
    settings = Settings(data_dir=tmp_path)
    with monkeypatch.context() as old:
        old.setattr(db, 'MIGRATIONS', db.MIGRATIONS[:8])
        db.initialize(settings.db_path)
        db.create_paper(settings.db_path, Paper(title='Old entry', reading_status='read'))
    with TestClient(create_app(settings)) as client:
        data = activity(client)
        assert (data['unread'], data['reading'], data['read']) == (0, 0, 1)
        assert len(data['daily']) == 30 and all(day['count'] == 0 for day in data['daily'])
        assert client.put(f'/api/documents/{uuid4()}/reading-day').status_code == 404
        assert client.get('/api/papers?read_on=invalid').status_code == 422


def test_daily_activity_is_idempotent_and_persists_across_midnight(tmp_path, monkeypatch):
    current = date(2026, 12, 31)
    monkeypatch.setattr(library, 'local_day', lambda: current)
    settings = Settings(data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        doc, _ = upload(client, 'Version one', title='Alpha')
        other, _ = upload(client, 'Another work', title='Beta', reading_status='reading')
        second = client.post('/api/documents', data={'paper_id': doc['paper_id']},
                             files={'file': ('v2.pdf', make_pdf([[(40, 750, 'Version two')]]))}).json()['document']
        assert client.get(f"/api/documents/{doc['id']}/file").status_code == 200
        assert activity(client)['daily'][-1]['count'] == 0
        for version in (doc, doc, second):
            assert record(client, version) == '2026-12-31'
        assert activity(client)['daily'][-1]['count'] == 1
        record(client, other)
        current += timedelta(days=1)
        record(client, second)
    with TestClient(create_app(settings)) as client:
        data = activity(client)
        assert (data['unread'], data['reading'], data['read']) == (1, 1, 0)
        assert data['daily'][-2:] == [{'date': '2026-12-31', 'count': 2}, {'date': '2027-01-01', 'count': 1}]
        listing = client.get('/api/papers?read_on=2027-01-01').json()
        assert [p['title'] for p in listing] == ['Alpha']
        assert [d['version'] for d in listing[0]['documents']] == [2, 1]
        assert client.get('/api/papers?read_on=2027-01-01&q=beta').json() == []
        current += timedelta(days=29)
        assert activity(client)['daily'][0] == {'date': '2027-01-01', 'count': 1}


def test_activity_and_filters_follow_merge_visibility_and_undo(tmp_path):
    with TestClient(create_app(Settings(data_dir=tmp_path))) as client:
        a, _ = upload(client, 'Document A', title='A', reading_status='read')
        b, _ = upload(client, 'Document B', title='B')
        today = record(client, b)
        left, right = a['paper_id'], b['paper_id']
        event = merge(client, left, right)
        def verify(expected):
            data = activity(client)
            assert data['daily'][-1]['count'] == len(expected)
            assert data['read'] + data['reading'] + data['unread'] == len(expected)
            assert {p['id'] for p in client.get(f'/api/papers?read_on={today}').json()} == expected
        verify({left})
        record(client, a)
        verify({left})
        client.put(f'/api/papers/{left}/visibility?removed=true')
        verify(set())
        client.put(f'/api/papers/{left}/visibility?removed=false')
        verify({left})
        assert client.post(f"/api/merges/{event['id']}/undo").status_code == 200
        verify({left, right})


def test_reader_promotes_library_status_and_reopening_does_not_downgrade_it(tmp_path):
    with TestClient(create_app(Settings(data_dir=tmp_path))) as client:
        doc, _ = upload(client, 'Paper with reading progress', title='Progress')
        paper_path = '/api/papers/' + doc['paper_id']
        log_path = f"/api/documents/{doc['id']}/reading-day"
        assert client.get(paper_path).json()['reading_status'] == 'unread'
        for progress, expected in [('reading', 'reading'), ('read', 'read'), ('reading', 'read')]:
            saved = client.put(log_path, params={'progress': progress})
            assert saved.json()['reading_status'] == expected
            assert client.get(paper_path).json()['reading_status'] == expected
        assert activity(client)['daily'][-1]['count'] == 1
