"""Delete one removed library entry, including the originals grouped under it."""
from contextlib import ExitStack
import json
from pathlib import Path
import re
from uuid import UUID

from app import db
from app.config import Settings
from app.services import pdf_import, translation
from app.services.storage import document_location
from app.services.workflow import digest


def deletion_plan(conn, paper_id: UUID):
    key = str(paper_id)
    paper = conn.execute('''SELECT p.title, p.removed, o.library_id FROM papers p
        JOIN paper_owners o ON o.original_id=p.id WHERE p.id=?''', (key,)).fetchone()
    if not paper:
        raise LookupError('文献不存在或已被删除')
    if not paper['removed'] or paper['library_id'] != key:
        raise ValueError('只能永久删除移除区的独立条目或合并主条目')
    owners = [row[0] for row in conn.execute(
        'SELECT original_id FROM paper_owners WHERE library_id=? ORDER BY original_id', (key,))]
    params = {'owners': json.dumps(owners)}
    documents = conn.execute('''SELECT id, storage_path, original_name FROM documents
        WHERE paper_id IN (SELECT value FROM json_each(:owners)) ORDER BY id''', params).fetchall()
    notes = [row[0] for row in conn.execute(
        'SELECT id FROM notes WHERE paper_id IN (SELECT value FROM json_each(:owners)) ORDER BY id', params)]
    # A multi-paper Idea task may use this paper as a secondary source.
    runs = conn.execute('''SELECT r.id,r.status FROM runs r WHERE
        document_id IN (SELECT id FROM documents WHERE paper_id IN (SELECT value FROM json_each(:owners)))
        OR EXISTS (SELECT 1 FROM json_each(r.input_scope,'$.sources') s
            JOIN notes n ON n.id=json_extract(s.value,'$.note_id')
            WHERE n.paper_id IN (SELECT value FROM json_each(:owners)))''', params).fetchall()
    if any(run['status'] in ('pending', 'running') for run in runs):
        raise ValueError('文献仍有任务排队或运行中，请完成后再删除')
    # Resolve secondary sources before their note rows disappear.
    params['runs'] = json.dumps([run['id'] for run in runs])
    sources = conn.execute('''SELECT id, idea_id FROM idea_sources
        WHERE paper_id IN (SELECT value FROM json_each(:owners)) ORDER BY id''', params).fetchall()
    title = paper['title'].strip() or (documents[0]['original_name'] if documents else '题目未提供')
    preview = {
        'title': title, 'papers': len(owners), 'documents': len(documents), 'notes': len(notes),
        'ideas': len({row['idea_id'] for row in sources}),
        'confirmation_token': digest([key, title, owners, [row['id'] for row in documents],
                                      notes, [row['id'] for row in sources]]),
    }
    return preview, params, documents


def cache_owner(path: Path, key: str) -> str | None:
    if not re.fullmatch('[0-9a-f]{64}', key) or path.is_symlink() or not path.is_file():
        return None
    try:
        cache = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(cache, dict) and cache.get('cache_key') == key:
            return str(UUID(str(cache.get('document_id'))))
    except ValueError:
        pass  # Never guess which document owns a corrupt cache.
    return None


def files_for_deletion(data_dir: Path, documents):
    root = data_dir.resolve()
    ids = {row['id'] for row in documents}
    for row in documents:
        path = document_location(root, UUID(row['id']), row['storage_path'])
        if path != root / row['storage_path']:
            raise ValueError('附件路径包含链接，已停止删除')
        if path.exists():
            if not path.is_file():
                raise ValueError('附件路径异常，已停止删除')
            yield path
    directory = root / 'translations'
    if not ids or not directory.exists():
        return
    if directory.resolve() != directory:
        raise ValueError('翻译缓存目录包含链接，已停止删除')
    for path in directory.glob('*.json'):
        if cache_owner(path, path.stem) in ids:
            yield path


PENDING = '.papertrail-deleting'


def recover_deletions(settings: Settings):
    """SQLite is authoritative if the process stopped between rename, commit and unlink."""
    root = settings.data_dir.resolve()
    with db.transaction(settings.db_path) as conn:
        for folder, suffix in [('documents', '.pdf'), ('translations', '.json')]:
            directory = root / folder
            if directory.resolve() != directory:
                continue
            for pending in directory.glob('*' + suffix + PENDING):
                if pending.is_symlink() or not pending.is_file():
                    continue
                original = pending.with_suffix('')
                try:
                    owner = str(UUID(original.stem)) if suffix == '.pdf' else cache_owner(pending, original.stem)
                    if not owner or (suffix == '.pdf' and owner != original.stem):
                        continue
                    if not conn.execute('SELECT 1 FROM documents WHERE id=?', (owner,)).fetchone():
                        pending.unlink(missing_ok=True)
                    elif not original.exists() and not original.is_symlink():
                        pending.rename(original)
                except (ValueError, OSError):
                    continue  # Ignore foreign names, retry locked files on the next startup.


def delete_rows(conn, params):
    owners = '(SELECT value FROM json_each(:owners))'
    documents = f'(SELECT id FROM documents WHERE paper_id IN {owners})'
    runs = '(SELECT value FROM json_each(:runs))'
    # Idea text and other papers' citations belong to the user independently.
    conn.execute(f'DELETE FROM idea_sources WHERE paper_id IN {owners}', params)
    conn.execute(f'UPDATE ideas SET generation_run_id=NULL WHERE generation_run_id IN {runs}', params)
    conn.execute(f'DELETE FROM notes WHERE paper_id IN {owners}', params)
    conn.execute(f'DELETE FROM run_steps WHERE run_id IN {runs}', params)
    conn.execute(f'DELETE FROM runs WHERE id IN {runs}', params)
    for table in ('parse_reports', 'evidence_blocks'):
        conn.execute(f'DELETE FROM {table} WHERE document_id IN {documents}', params)
    for table in ('documents', 'reading_days'):
        conn.execute(f'DELETE FROM {table} WHERE paper_id IN {owners}', params)
    conn.execute(f'DELETE FROM paper_relations WHERE left_id IN {owners} OR right_id IN {owners}', params)
    conn.execute(f'DELETE FROM merge_events WHERE primary_paper_id IN {owners} OR secondary_paper_id IN {owners}', params)
    conn.execute(f'DELETE FROM papers WHERE id IN {owners}', params)


def delete_paper(settings: Settings, paper_id: UUID, token: str):
    staged = []
    with translation.LOCK, pdf_import.IMPORT_LOCK, ExitStack() as rollback:
        with db.transaction(settings.db_path) as conn:
            preview, params, documents = deletion_plan(conn, paper_id)
            if token != preview['confirmation_token']:
                raise ValueError('文献、附件或引用已变化，请刷新后重新确认删除范围')
            for path in files_for_deletion(settings.data_dir, documents):
                pending = path.with_name(path.name + PENDING)
                if pending.exists() or pending.is_symlink():
                    raise ValueError('存在未完成的文件清理，请重启后端后再试')
                path.rename(pending)
                rollback.callback(pending.rename, path)
                staged.append(pending)
            delete_rows(conn, params)
        rollback.pop_all()
    cleanup_pending = False
    for pending in staged:
        try:
            pending.unlink(missing_ok=True)
        except OSError:
            cleanup_pending = True
    return {'deleted': True, 'cleanup_pending': cleanup_pending}
