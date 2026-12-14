from io import BytesIO
import json
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from app.agents import assistant, client as transport
from app.agents.client import Completion
from app.config import Settings
from app.main import create_app
from test_dedup import merge
from test_pdf_import import make_pdf, upload


@pytest.fixture
def api(tmp_path, monkeypatch):
    def no_network(*args, **kwargs):
        pytest.fail('unexpected model request')
    monkeypatch.setattr(transport, 'urlopen', no_network)
    settings = Settings('https://stub.invalid/v1', 'test-model', 'fixture-key', data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        yield client


def path(doc):
    return '/api/documents/' + doc['id'] + '/assistant'


def test_open_and_follow_up_only_send_current_attachment_on_question(api, monkeypatch):
    result = upload(api, make_pdf([[(40, 730, 'Abstract')], [(40, 730, 'The trial used 17 samples.')]],
                                  metadata={'Title': 'Study of samples'})).json()
    doc = result['document']
    other = api.post('/api/documents', files={'file': ('alternative.pdf', make_pdf([[(40, 730, 'Private alternative')]]))},
                     data={'paper_id': doc['paper_id']}).json()['document']
    info = api.post(path(doc)).json()
    assert info['pages'] == info['page_count'] == 2
    assert info['title'] == 'Study of samples' and info['configured']
    question = {'question': 'How many samples?', 'attachment_id': info['attachment_id']}
    assert api.post(path(other) + '/questions', json=question).status_code == 409
    calls = []

    def respond(req, timeout):
        assert req.full_url == 'https://stub.invalid/v1/chat/completions'
        payload = json.loads(req.data)
        assert payload['model'] == 'test-model'
        assert 'Private alternative' not in str(payload) and '%PDF' not in str(payload)
        data = json.loads(payload['messages'][1]['content'])
        calls.append(data)
        assert data['lines'][1] == {'page': 2, 'line': 2, 'text': 'The trial used 17 samples.'}
        content = json.dumps({'answer': '17 samples.', 'citations': [2, 2]})
        return BytesIO(json.dumps({'choices': [{'finish_reason': 'stop', 'message': {'content': content}}]}).encode())

    monkeypatch.setattr(transport, 'urlopen', respond)
    reply = api.post(path(doc) + '/questions', json=question)
    assert reply.json() == {'answer': '17 samples.', 'evidence_ids': [result['evidence'][1]['id']]}
    history = [{'question': question['question'], 'answer': reply.json()['answer']}]
    assert api.post(path(doc) + '/questions', json={**question, 'question': 'Which page?', 'history': history}).status_code == 200
    assert not calls[0]['history'] and calls[1]['history'] == history
    assert 'fixture-key' not in reply.text


def test_missing_modified_unreadable_and_deleted_pdf_cannot_answer(api, tmp_path):
    assert api.post(f'/api/documents/{uuid4()}/assistant').status_code == 404
    scan = upload(api, make_pdf([[]], image=True)).json()['document']
    assert api.post(path(scan)).status_code == 409
    doc = upload(api, make_pdf([[(40, 730, 'A paper')]]), 'fallback.pdf').json()['document']
    info = api.post(path(doc)).json()
    assert info['title'] == 'fallback.pdf'
    payload = {'question': 'test', 'attachment_id': info['attachment_id']}
    stored = tmp_path / doc['storage_path']
    stored.write_bytes(b'%PDF-changed')
    assert api.post(path(doc) + '/questions', json=payload).status_code == 409
    stored.unlink()
    assert api.post(path(doc)).status_code == 404
    paper = '/api/papers/' + doc['paper_id']
    api.put(paper + '/visibility?removed=true')
    token = api.get(paper + '/deletion').json()['confirmation_token']
    assert api.delete(paper, params={'confirmation_token': token}).status_code == 200
    assert api.post(path(doc) + '/questions', json=payload).status_code == 404


def test_merged_paper_owner_and_no_model_config(tmp_path):
    with TestClient(create_app(Settings(data_dir=tmp_path))) as client:
        doc = upload(client, make_pdf([[(40, 730, 'Original')]], metadata={'Title': 'Main title'})).json()['document']
        other = upload(client, make_pdf([[(40, 730, 'Another')]])).json()['document']
        merge(client, doc['paper_id'], other['paper_id'])
        info = client.post(path(other)).json()
        assert info['title'] == 'Main title' and not info['configured']
        payload = {'question': 'Why?', 'attachment_id': info['attachment_id']}
        assert client.post(path(other) + '/questions', json=payload).status_code == 503


def test_answer_requires_valid_input_and_real_citations(api, monkeypatch):
    doc = upload(api, make_pdf([[(40, 730, 'Only line')]])).json()['document']
    payload = {'question': 'Why?', 'attachment_id': api.post(path(doc)).json()['attachment_id']}
    url = path(doc) + '/questions'
    for invalid in [{'question': '  '}, {'question': 'a'*1001}, {'history': [{'question':'q','answer':'a'}]*4},
                    {'lines': ['invented']}]:
        assert api.post(url, json={**payload, **invalid}).status_code == 422
    for citations in [[0], [2], ['1'], [True], []]:
        content = json.dumps({'answer': 'fabricated answer', 'citations': citations})
        monkeypatch.setattr(assistant, 'complete', lambda *args: Completion(content, None, 1))
        response = api.post(url, json=payload)
        assert 'fabricated answer' not in response.text
        if citations:
            assert response.status_code == 503
        else:
            assert response.json()['evidence_ids'] == [] and '不足' in response.json()['answer']


def test_long_document_retrieves_late_matches_and_limits_text():
    lines = [{'physical_page': i+1, 'text': 'filler text ' * 50} for i in range(180)]
    lines[-1]['text'] = 'The unusual feature is zeolite.'
    lines[-2]['text'] = 'Limitations of the proposed study.'
    lines[89]['text'] = 'Middle of the paper.'
    request = assistant.Question(attachment_id='a'*64, question='第 90 页讲了什么？zeolite 有哪些局限？')
    selection = assistant.passages(lines, request)
    assert {90, 179, 180} <= {row['physical_page'] for row in selection}
    assert sum(len(row['text']) for row in selection) <= 16000
