import json

from fastapi.testclient import TestClient
import pytest

from app.agents import assistant
from app.agents.client import Completion
from app.config import Settings
from app.main import create_app
from test_dedup import body, compare, merge, upload


@pytest.fixture
def library(tmp_path):
    settings = Settings('https://stub.invalid/v1', 'test-model', 'fixture-key', data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        left, _ = upload(client, 'Wheat yield increased.', title='First study', year=2024)
        right, _ = upload(client, 'Wheat yield dropped.', title='Second study', year=2025)
        yield client, left, right


def test_graph_calendar_and_year_filter_follow_library(library):
    client, left, right = library
    a, b = left['paper_id'], right['paper_id']
    assert [p['id'] for p in client.get('/api/papers?year=2024').json()] == [a]
    relation = body(compare(client, a, b), kind='related')
    assert client.put('/api/paper-relations', json=relation).status_code == 200
    for doc in [left, right]:
        url = '/api/documents/' + doc['id']
        client.put(url + '/reading-day')
        assert client.post(url + '/reading-time?seconds=12').status_code == 200
        assert client.post(url + '/reading-time?seconds=90').status_code == 422
    def stats():
        return client.get('/api/research/summary').json()
    initial = stats()
    assert initial['days'] == {initial['today']: 2} and initial['seconds'] == 24
    assert len(initial['links']) == 1 and initial['links'][0]['kind'] == 'related'
    client.put('/api/papers/' + b + '/visibility?removed=true')
    assert stats()['seconds'] == 12 and not stats()['links']
    client.put('/api/papers/' + b + '/visibility?removed=false')
    merge(client, a, b)
    assert stats()['days'] == {initial['today']: 1} and stats()['seconds'] == 24
    assert not stats()['links']


def test_local_search_scope_versions_and_missing_files(library, monkeypatch, tmp_path):
    client, left, right = library
    monkeypatch.setattr(assistant, 'complete', lambda *_: pytest.fail('Unexpected request'))
    a, b = left['paper_id'], right['paper_id']
    def search(q, ids=()):
        return client.post('/api/research/questions', json=dict(question=q, paper_ids=ids, search_only=True))
    assert search('unknownterm').json()['sources'] == []
    assert [s['paper_id'] for s in search('increased').json()['sources']] == [a]
    assert [s['paper_id'] for s in search('yield', [b]).json()['sources']] == [b]
    client.put('/api/papers/' + b + '/visibility?removed=true')
    assert search('yield', [b]).status_code == 409
    assert [s['paper_id'] for s in search('yield').json()['sources']] == [a]
    client.put('/api/papers/' + b + '/visibility?removed=false')
    merge(client, a, b)
    result, = search('yield dropped').json()['sources']
    assert result['paper_id'] == a and result['document_id'] == right['id']
    (tmp_path / right['storage_path']).unlink()
    assert search('yield dropped', [a]).status_code == 409


def test_multi_document_answer_validates_evidence(library, monkeypatch):
    client, left, right = library
    citations = [1, 2, 1]
    def complete(settings, prompt, user):
        payload = json.loads(user)
        assert set(payload['titles'].values()) == {'First study', 'Second study'}
        assert {row['paper'] for row in payload['lines']} == {1, 2}
        return Completion(json.dumps(dict(answer='Mixed findings', citations=citations)), None, 1)
    monkeypatch.setattr(assistant, 'complete', complete)
    def ask():
        return client.post('/api/research/questions', json={'question': 'Compare wheat yield'})
    result = ask().json()
    assert result['answer'] == 'Mixed findings' and len(result['sources']) == 2
    assert {s['document_id'] for s in result['sources']} == {left['id'], right['id']}
    for source in result['sources']:
        evidence = client.get('/api/documents/' + source['document_id']).json()['evidence']
        assert source['id'] == evidence[0]['id'] and source['physical_page'] == 1
    citations.append(999)
    assert ask().status_code == 503
    citations.clear()
    assert '不足' in ask().json()['answer']


def test_library_sampling_limit_and_unrelated_query(library, monkeypatch):
    client, left, right = library
    ids = [left['paper_id'], right['paper_id']]
    for i in range(5):
        doc, _ = upload(client, f'Wheat study number {i}', title=f'Study {i}')
        ids.append(doc['paper_id'])
    calls = []
    def complete(settings, prompt, user):
        calls.append(json.loads(user))
        return Completion(json.dumps(dict(answer='Sample', citations=[1])), None, 1)
    monkeypatch.setattr(assistant, 'complete', complete)
    path = '/api/research/questions'
    assert client.post(path, json={'question': 'Wheat', 'paper_ids': ids}).status_code == 422
    assert client.post(path, json={'question': 'quasar'}).json()['sources'] == [] and not calls
    assert client.post(path, json={'question': 'Wheat'}).status_code == 200
    payload, = calls
    assert len(payload['titles']) == 6
    assert len(payload['lines']) <= 200 and sum(len(row['text']) for row in payload['lines']) <= 16000
