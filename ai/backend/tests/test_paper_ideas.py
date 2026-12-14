"""Paper-to-Idea uses the existing verified-source pipeline without manual source selection."""
import json
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from app.agents import client as model_client, ideas as idea_agent, paper_reading, reading
from app.config import Settings
from app.main import create_app
from app.services.retrieval import idea_context, MAX_BLOCKS, MAX_CHARS
from app.services.reading_runs import list_notes
from test_ideas import setup
from test_pdf_import import make_pdf
from test_reading import upload, wait_run


def start_paper_idea(client, did, **conditions):
    response = client.post(f'/api/documents/{did}/idea-runs', json=conditions)
    assert response.status_code == 202, response.text
    return wait_run(client, response.json()['id'])


def configure(settings, monkeypatch):
    calls, ideas = setup(settings, monkeypatch)
    def analyse(settings, evidence):
        calls['reading'] += 1
        source = evidence[-1]
        items = [{'field': field, 'content_type': 'author_statement', 'content': 'Controlled grounded summary',
                  'verification_status': 'unchecked', 'evidence_ids': [str(source.id)]} for field in paper_reading.FIELDS]
        return model_client.Completion(json.dumps({'items': items}), {'total_tokens': 12}, 1)
    def verify(settings, items, evidence):
        calls['verification'] += 1
        return model_client.Completion(json.dumps({'items': [{'item_id': str(item.id), 'status': 'supported',
               'reason': 'Controlled check against original evidence', 'evidence_ids': [str(evidence[-1].id)]} for item in items]}), None, 1)
    monkeypatch.setattr(paper_reading, 'read', analyse)
    monkeypatch.setattr(paper_reading, 'request_verification', verify)
    return calls, ideas


def test_paper_flow_reads_verifies_and_saves_idea_without_manual_sources(tmp_path, monkeypatch):
    settings = Settings('https://controlled.invalid/v1', 'controlled', 'secret', data_dir=tmp_path)
    calls, ideas = configure(settings, monkeypatch)
    original = idea_agent.complete
    def controlled(*args, **kwargs):
        assert model_client.request_timeout.get() == 300
        return original(*args, **kwargs)
    monkeypatch.setattr(idea_agent, 'complete', controlled)
    with TestClient(create_app(settings)) as client:
        did = upload(client, make_pdf([[(40, 750, 'Conclusion: small models are limited by input noise.'),
                                       (40, 710, 'Future work: study input masking under noisy observations.')]]))
        run = start_paper_idea(client, did, interest='robustness', resources='CPU')
        assert run['status'] == 'succeeded', run
        assert set(run['output']['nodes']) == {'reading', 'verification', 'idea'}
        assert calls['writing'] == 0
        assert run['input_scope']['paper_idea'] and run['input_scope']['timeout_seconds'] == 300
        saved = client.get('/api/ideas').json()
        assert len(saved) == 1 and saved[0]['id'] == run['output']['idea_id']
        assert saved[0]['status'] == 'draft' and not saved[0]['is_user_edited']
        assert saved[0]['generation_run_id'] and saved[0]['sources']
        assert all(source['document_id'] == did and source['note_id'] and source['evidence_id'] for source in saved[0]['sources'])
        assert 'Future work' in ''.join(value['text'] for value in ideas[0]['paper_content'])
        assert ideas[0]['conditions']['idea_focus'] == 'future_work_conclusion'
        assert all(value['verification_run_id'] for value in ideas[0]['verified_sources'])
        assert client.get(f'/api/documents/{did}/reading-runs').json()[0]['id'] == run['id']
        assert client.app.state.reading_worker.executor.submit(model_client.request_timeout.get).result() == 60
    assert model_client.request_timeout.get() == 60


def test_priority_retrieval_keeps_future_work_beyond_first_forty_blocks_and_citations(tmp_path):
    settings = Settings(data_dir=tmp_path)
    pages = [[(40, 750, f'Background limitations page {i}: ' + 'a' * 20)] for i in range(45)]
    pages += [[(40, 750, '9.Conclusions'), (40, 710, 'Performance depends on noise.')],
              [(40, 750, '8.DiscussionandFutureDirections'), (40, 710, 'Test masking against realistic noise.')]]
    with TestClient(create_app(settings)) as client:
        did = upload(client, make_pdf(pages))
        blocks = client.get('/api/documents/' + did).json()['evidence']
        chosen = idea_context(settings.db_path, UUID(did))
        assert any('FutureDirections' in block.text for block in chosen)
        assert any('Conclusion' in block.text for block in chosen)
        assert len(chosen) <= MAX_BLOCKS and sum(len(block.text) for block in chosen) <= MAX_CHARS
        original = blocks[0]
        anchored = idea_context(settings.db_path, UUID(did), [UUID(original['id'])])
        assert next(block for block in anchored if str(block.id) == original['id']).text == original['text']
        other = upload(client, make_pdf([[(40, 750, 'Other unrelated document.')]]))
        with pytest.raises(ValueError, match='当前文件'):
            idea_context(settings.db_path, UUID(other), [UUID(original['id'])])


def test_failed_idea_retries_only_failed_node_and_keeps_notes(tmp_path, monkeypatch):
    settings = Settings('https://controlled.invalid/v1', 'controlled', 'secret', data_dir=tmp_path)
    calls, _ = configure(settings, monkeypatch)
    original = idea_agent.complete
    monkeypatch.setattr(idea_agent, 'complete', lambda *args: (_ for _ in ()).throw(model_client.ModelError('controlled timeout', 2)))
    with TestClient(create_app(settings)) as client:
        did = upload(client)
        failed = start_paper_idea(client, did)
        assert failed['status'] == 'failed' and client.get('/api/ideas').json() == []
        before = [note.model_dump(mode='json') for note in list_notes(settings, UUID(did))]
        assert client.app.state.reading_worker.executor.submit(model_client.request_timeout.get).result() == 60
        assert model_client.request_timeout.get() == 60
        monkeypatch.setattr(idea_agent, 'complete', original)
        response = client.post('/api/workflow-runs/' + failed['id'] + '/retry')
        assert response.status_code == 202
        retried = wait_run(client, failed['id'])
        assert retried['status'] == 'succeeded', retried
        assert calls['reading'] == 1 and calls['writing'] == 0
        assert retried['output']['nodes']['reading']['cached']
        assert [note.model_dump(mode='json') for note in list_notes(settings, UUID(did))] == before


def test_paper_flow_validation_and_no_model_without_evidence(tmp_path, monkeypatch):
    settings = Settings('https://controlled.invalid/v1', 'controlled', 'secret', data_dir=tmp_path)
    configure(settings, monkeypatch)
    with TestClient(create_app(settings)) as client:
        missing = client.post(f'/api/documents/{uuid4()}/idea-runs', json={})
        assert missing.status_code == 404
        did = upload(client, make_pdf([[]], image=True))
        assert client.post(f'/api/documents/{did}/idea-runs', json={}).status_code == 409
        assert client.post(f'/api/documents/{did}/idea-runs', json={'interest': 'a' * 1001}).status_code == 422
        assert client.post(f'/api/documents/{did}/idea-runs', json={'sources': []}).status_code == 422


def test_focused_analysis_uses_four_fields_and_keeps_grounding_checks(tmp_path, monkeypatch):
    settings = Settings('https://controlled.invalid/v1', 'controlled', 'secret', data_dir=tmp_path)
    with TestClient(create_app(settings)) as client:
        did = upload(client)
        evidence = idea_context(settings.db_path, UUID(did))
        source = evidence[0]
        payload = {'items': [{'field': field, 'content_type': 'author_statement', 'content': 'Grounded summary',
                            'verification_status': 'unchecked', 'evidence_ids': [str(source.id)]} for field in paper_reading.FIELDS]}
        def respond(settings, system, user, *, timeout_seconds):
            assert timeout_seconds == 300 and 'future_work' in system
            assert json.loads(user)['paper_content'][0]['id'] == str(source.id)
            return model_client.Completion(json.dumps(payload), None, 1)
        monkeypatch.setattr(reading, 'complete', respond)
        reply = paper_reading.read(settings, evidence)
        assert {item.field for item in paper_reading.validate_output(reply.content, evidence)} == set(paper_reading.FIELDS)
        checked = paper_reading.validate_output(reply.content, evidence)
        assert checked[0].quotes[0].text == source.text[:1200]
        verdicts = {'items': [{'item_id': str(item.id), 'status': 'supported', 'reason': 'Original evidence supports the claim',
                             'evidence_ids': [str(source.id)]} for item in checked]}
        def verify_reply(settings, system, user):
            assert 'quotes' in json.loads(user)['claims'][0]
            return model_client.Completion(json.dumps(verdicts), None, 1)
        monkeypatch.setattr(paper_reading.verification, 'complete', verify_reply)
        verified = paper_reading.request_verification(settings, checked, evidence)
        result = paper_reading.validate_verification(verified.content, checked, evidence)
        assert result[0].quotes[0].text == source.text[:1200]
        verdicts['items'][0]['evidence_ids'] = [str(uuid4())]
        with pytest.raises(ValueError, match='证据ID'):
            paper_reading.validate_verification(json.dumps(verdicts), checked, evidence)
        payload['items'][0]['evidence_ids'] = [str(uuid4())]
        with pytest.raises(ValueError, match='证据ID'):
            paper_reading.validate_output(json.dumps(payload), evidence)


def test_paper_flow_does_not_create_ideas_when_verification_rejects_sources(tmp_path, monkeypatch):
    settings = Settings('https://controlled.invalid/v1', 'controlled', 'secret', data_dir=tmp_path)
    _, calls = configure(settings, monkeypatch)
    def reject(settings, items, evidence):
        return model_client.Completion(json.dumps({'items': [{'item_id': str(item.id), 'status': 'not_reported',
               'reason': 'No supporting evidence in supplied original', 'evidence_ids': []} for item in items]}), None, 1)
    monkeypatch.setattr(paper_reading, 'request_verification', reject)
    with TestClient(create_app(settings)) as client:
        did = upload(client)
        result = start_paper_idea(client, did)
        assert result['status'] == 'failed' and '没有已支持' in result['error']
        assert client.get('/api/ideas').json() == [] and calls == []
