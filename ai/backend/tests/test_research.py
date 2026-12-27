import json

from fastapi.testclient import TestClient
import pytest

from app.agents import assistant
from app.agents.client import Completion
from app.config import Settings
from app.main import create_app
from test_dedup import body, compare, merge, upload
from test_pdf_import import make_pdf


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


def test_method_search_and_overlong_verified_citation_list(library, monkeypatch):
    client, *_ = library
    ids = []
    for name in ('Transformer', 'Random Forest'):
        lines = ['Introduction', 'Motivation.', '3. Methods', 'We use a', name + ' model.']
        lines += [f'Our algorithm uses {i} layers.' for i in range(2, 9)]
        lines += ['References', 'Unrelated method methods model approach proposed architecture.']
        pdf = make_pdf([[(40, 750-i*20, line) for i, line in enumerate(lines)]])
        doc = client.post('/api/documents', files={'file': (name+'.pdf', pdf)}).json()['document']
        ids.append(doc['paper_id'])
    query = dict(paper_ids=ids, question='这些论文的主要研究方法有哪些异同？')
    path = '/api/research/questions'
    local = client.post(path, json={**query, 'search_only': True}).json()['sources']
    assert {s['text'] for s in local} == {'We use a Transformer model.', 'We use a Random Forest model.'}
    assert all(s['end_id'] != s['id'] for s in local)
    citations = list(range(1, 14))
    def respond(settings, prompt, user):
        lines = json.loads(user)['lines']
        assert len(lines) == 16 and 'Unrelated' not in str(lines)
        return Completion(json.dumps(dict(answer='Methods compared', citations=citations)), None, 1)
    monkeypatch.setattr(assistant, 'complete', respond)
    reply = client.post(path, json=query).json()
    assert len(reply['sources']) == 6 and {s['paper_id'] for s in reply['sources']} == set(ids)
    citations.append(999)
    assert client.post(path, json=query).status_code == 503


def test_method_headings_and_reference_only_fallback():
    def extract(*texts):
        return assistant.method_passages([dict(id=i, physical_page=1, text=t) for i, t in enumerate(texts)])
    assert not extract('Introduction', 'Unrelated.', '参考文献', 'Our method uses classifiers.')
    assert extract('2. 研究方法', '采用随机森林', '进行分类。', '参考文献')[0][1]['text'] == '采用随机森林进行分类。'
    assert extract('Abstract', 'We propose a new classifier.', 'Bibliography')[0][1]['text'] == 'We propose a new classifier.'


def test_legacy_method_quotes_only_restore_matching_spaces():
    from io import BytesIO
    from app.services.pdf_text import restore_spaces
    text = 'Our framework uses a retrieval algorithm.'
    original = text.replace(' ', '')
    rows = [dict(physical_page=1, text=value) for value in (original, original+'x')]
    restore_spaces(BytesIO(make_pdf([[(40, 700, text)]])), rows)
    assert rows[0]['text'] == text and rows[1]['text'] == original+'x'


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
