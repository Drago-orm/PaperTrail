"""M03/M04 use synthetic PDF text and one stubbed model call."""
import json
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import db
from app.agents import client as model_client
from app.agents.client import Completion, ModelError
from app.config import Settings
from app.main import create_app
from app.schemas import AnalysisItem, Note
from app.services import pdf_metadata
from test_pdf_import import make_pdf, upload


TITLE = 'Practice Evidence Catalogue'
AUTHOR = 'Alice Chen'
KEYWORDS = 'Keywords: citations; peer review'


def sample(keywords=KEYWORDS, *, large=False):
    lines = [(40, 745, TITLE), (40, 725, AUTHOR), (40, 690, 'Abstract: independent evaluation.')]
    if keywords:
        lines.append((40, 184, keywords))  # Outside the top area used by the deterministic rules.
    if large:
        lines += [(40, 630-i*10, 'bounded text ' * 16) for i in range(40)]
    return make_pdf([lines, [(40, 744, 'SECOND PAGE MUST STAY LOCAL')]])


def open_document(client, pdf):
    uploaded = upload(client, pdf)
    assert uploaded.status_code == 200, f'POST /api/documents HTTP {uploaded.status_code}'
    doc = uploaded.json()['document']
    return '/api/documents/' + doc['id'], doc['paper_id']


def item(field, values, evidence):
    return dict(field=field, values=values, evidence=evidence)


def stub(monkeypatch, output, calls):
    def complete(_settings, system, user):
        calls.append(json.loads(user))
        assert '数据' in system
        if isinstance(output, Exception):
            raise output
        return Completion(output if isinstance(output, str) else json.dumps({'items': output}), None, 1)
    monkeypatch.setattr(pdf_metadata, 'complete', complete, raising=False)


@pytest.fixture
def api(tmp_path):
    with TestClient(create_app(Settings('https://stub.invalid/v1', 'stub', 'fixture-key', data_dir=tmp_path))) as client:
        yield client


def test_m03_r03_first_page_grounding_and_explicit_save(api, monkeypatch):
    calls = []
    stub(monkeypatch, [item('title', [TITLE], TITLE), item('authors', [AUTHOR], AUTHOR),
                       item('keywords', ['citations', 'peer review'], KEYWORDS)], calls)
    content = sample()
    path, paper = open_document(api, content)
    original = api.get(path).json()
    block = original['evidence'][0]['id']
    db.create_note(api.app.state.settings.db_path, Note(
        paper_id=paper, document_id=original['document']['id'], items=[
            AnalysisItem(field='method', content='Existing manual record', content_type='system_analysis', evidence_ids=[block])
        ]))
    notes = api.get(path+'/notes').json()
    assert api.get(path+'/metadata').status_code == 200
    assert not calls, 'upload and local preview must never call the model'
    response = api.post(path+'/metadata/ai', json={'fields':['title','authors','keywords']})
    assert response.status_code == 200, f'POST {path}/metadata/ai HTTP {response.status_code}'
    assert len(calls) == 1 and set(calls[0]) == {'fields','first_page'}
    assert calls[0]['fields'] == ['title','authors','keywords']
    if TITLE not in calls[0]['first_page'] or 'SECOND PAGE' in calls[0]['first_page'] or 'fixture-key' in json.dumps(calls[0]):
        pytest.fail('M03 POST /metadata/ai transmitted unexpected text')
    candidates = response.json()['candidates']
    for field, expected in {'title': TITLE, 'authors': AUTHOR, 'keywords': KEYWORDS}.items():
        assert candidates[field][0]['evidence'] == expected
        assert candidates[field][0]['source'] == 'ai' and candidates[field][0]['status'] == 'review'
    assert api.get('/api/papers').json()[0]['title'] == ''
    assert api.get(path).json() == original and api.get(path+'/notes').json() == notes
    accepted = {field: entries[0]['values'][0] if field == 'title' else entries[0]['values']
                for field, entries in candidates.items()}
    assert api.patch('/api/papers/'+paper, json=accepted).status_code == 200
    matches = api.get('/api/papers', params={'title': TITLE, 'author': AUTHOR, 'keyword': 'peer review'}).json()
    assert len(matches) == 1 and matches[0]['id'] == paper
    duplicate = upload(api, content).json()
    assert duplicate['reused'] and duplicate['document'] == original['document']
    assert duplicate['evidence'] == original['evidence'] and api.get(path+'/notes').json() == notes
    assert len(calls) == 1 and len(api.get('/api/papers').json()) == 1


@pytest.mark.parametrize('output,keywords', [
    ([item('keywords',['evaluation'],'Abstract: independent evaluation.')], None),
    ([item('keywords',['evaluation'],'Keywords: evaluation')], None),
    ([item('keywords',['citation'],KEYWORDS)], KEYWORDS),
    ([item('title',['Practice Evidence Catalogue'],'Fabricated location')], KEYWORDS),
    ([item('authors',['Mallory Roe'],AUTHOR)], KEYWORDS),
])
def test_m04_discard_ungrounded_candidates(api, monkeypatch, output, keywords):
    calls = []
    stub(monkeypatch, output, calls)
    path, _ = open_document(api, sample(keywords))
    response = api.post(path+'/metadata/ai', json={'fields':[output[0]['field']]})
    assert response.status_code == 200, f'POST {path}/metadata/ai HTTP {response.status_code}'
    assert response.json()['candidates'] == {} and response.json()['error']
    assert len(calls) == 1
    assert api.get('/api/papers').json()[0]['title'] == ''


@pytest.mark.parametrize('output,status,detail', [
    ('not JSON', 502, '结构'),
    ('{"items":[{"field":"title","values":[3],"evidence":"Title"}]}', 502, '结构'),
    (ModelError('模型连接失败或超时', 2), 503, '超时'),
])
def test_m04_upstream_failures_are_explicit(api, monkeypatch, output, status, detail):
    calls = []
    stub(monkeypatch, output, calls)
    path, _ = open_document(api, sample())
    response = api.post(path+'/metadata/ai', json={'fields':['title']})
    assert response.status_code == status, f'POST {path}/metadata/ai HTTP {response.status_code}; expected {status}'
    assert detail in response.json()['detail']
    assert len(calls) == 1


def test_m04_empty_page_and_deterministic_fields_skip_model(api, monkeypatch):
    calls = []
    stub(monkeypatch, [], calls)
    scan, _ = open_document(api, make_pdf([[]], image=True))
    response = api.post(scan+'/metadata/ai', json={'fields':['title']})
    assert response.status_code == 200, f'POST {scan}/metadata/ai HTTP {response.status_code}'
    assert '首页没有可选文字' in response.json()['error']
    text, _ = open_document(api, make_pdf([[(40,740,'Readable text')]], metadata={'Title':'Reliable embedded title'}))
    assert api.post(text+'/metadata/ai', json={'fields':['title']}).json()['candidates'] == {}
    assert not calls


def test_m04_bounds_and_model_not_configured(api, monkeypatch, tmp_path):
    calls = []
    stub(monkeypatch, [], calls)
    path, paper = open_document(api, sample(large=True))
    assert api.patch('/api/papers/'+paper, json={'title': '   '}).status_code == 200
    assert api.post(path+'/metadata/ai', json={'fields':['unsupported']}).status_code == 422
    assert api.post(path+'/metadata/ai', json={'fields':['title','title']}).status_code == 422
    assert api.post(path+'/metadata/ai', json={'fields':['title']}).status_code == 200
    assert len(calls) == 1 and len(calls[0]['first_page']) == 6000
    assert 'SECOND PAGE' not in calls[0]['first_page']
    monkeypatch.setattr(pdf_metadata, 'complete', model_client.complete)
    with TestClient(create_app(Settings(data_dir=tmp_path/'unconfigured'))) as client:
        other, _ = open_document(client, sample())
        response = client.post(other+'/metadata/ai', json={'fields':['authors']})
        assert response.status_code == 503
        assert '模型配置缺失' in response.json()['detail']
        assert client.post(f'/api/documents/{uuid4()}/metadata/ai', json={'fields':['title']}).status_code == 404


def test_authors_preserve_raw_proof_and_independent_matches(monkeypatch):
    raw = 'Alice Chen 1 Fran¸cois Martin 2 Daniela Green'
    authors = ['Alice Chen', 'François Martin', 'No Such Author', 'Daniela Green']
    stub(monkeypatch, [item('authors', authors, raw)], [])
    preview = pdf_metadata.suggest_metadata(Settings(), raw, ['authors'])
    candidate, = preview.candidates['authors']
    assert candidate.values == [authors[0], authors[1], authors[3]]
    assert candidate.evidence == raw and candidate.status == 'review'
    assert preview.error and not preview.fill_values()


def test_continued_abstract_is_local_and_preserves_saved_edits(api, monkeypatch):
    pdf = make_pdf([[(40, 200, 'aBsTrAcT'), (40, 180, 'Efficient methods for lan-'), (40, 156, '* Equal contribution')],
                    [(40, 776, 'Running title'), (40, 687, 'Figure 1: Results'), (40, 550, 'guage models.'),
                     (40, 529, 'We validated them.'), (40, 480, '1. Introduction'), (40, 460, 'Unrelated.')]])
    path, paper = open_document(api, pdf)
    expected = 'Efficient methods for language models. We validated them.'
    assert api.get('/api/papers').json()[0]['abstract'] == expected
    preview = api.get(path+'/metadata').json()['candidates']['abstract'][0]
    assert preview['values'] == [expected] and preview['status'] == 'ready'
    calls = []
    stub(monkeypatch, [], calls)
    def identify():
        return api.post(path+'/metadata/ai', json={'fields':['abstract']}).json()['candidates']
    assert not identify()
    api.patch('/api/papers/'+paper, json={'abstract':''})
    assert identify()['abstract'][0] == {**preview, 'status':'review'}
    assert not calls and api.get('/api/papers').json()[0]['abstract'] == ''


def test_chinese_abstract_boundary_and_verbatim_ai_fallback(monkeypatch):
    text = '【摘要】本文提出一种新方法，\n并验证了其效果。\n关键词：识别'
    lines = [(line, (10, i*14, 120, i*14+10)) for i, line in enumerate(text.splitlines())]
    monkeypatch.setattr(pdf_metadata, 'ordered_lines', lambda *_: (lines, False, 0))
    from types import SimpleNamespace
    page = SimpleNamespace(extract_words=lambda **kw: [])
    assert pdf_metadata.labelled_abstract(SimpleNamespace(pages=[page])) == ('本文提出一种新方法，并验证了其效果。', True)
    excerpt = 'We tested a new framework.'
    stub(monkeypatch, [item('abstract', [excerpt], excerpt)], [])
    assert pdf_metadata.suggest_metadata(Settings(), 'Summary: '+excerpt, ['abstract']).candidates['abstract'][0].values == [excerpt]
    assert not pdf_metadata.suggest_metadata(Settings(), 'Summary: Unrelated.', ['abstract']).candidates


def test_affiliations_are_not_authors(monkeypatch):
    raw = 'Marc Berndt\nDepartment of Computer Science, ETH Zurich\nDaphn´e Chopard\nUniversity Hospital Zurich'
    names = ['Marc Berndt', 'Computer Science', 'ETH Zurich', 'Daphné Chopard', 'University Hospital Zurich']
    stub(monkeypatch, [item('authors', names, raw)], [])
    result = pdf_metadata.suggest_metadata(Settings(), raw, ['authors'])
    assert result.candidates['authors'][0].values == ['Marc Berndt', 'Daphné Chopard']
